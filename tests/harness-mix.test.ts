import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { exits } from "@tinkered/cli/test";
import { createScope, type Resource, resource } from "@tinkered/core";
import { makeTestRandom } from "@tinkered/core/testing";
import { RedisClient } from "bun";
import { afterEach, expect, test } from "vite-plus/test";

import type { Event, Work } from "@/harness/contract";
import { harness } from "@/harness/harness.server";
import { postgres } from "@/harness/postgres.server";
import { redis } from "@/harness/redis.server";
import type { Log, Queue, Timers } from "@/harness/slots";
import { sqlite } from "@/harness/sqlite.server";
import type { View } from "@/harness/view";

// The harness on a log, a queue and timers that are not one database, while each of them fails at
// random: before a call does its work, or after it. The second one is a crash between two writes.
// No words may get lost, and no old holder may write.

const { HARNESS_POSTGRES: pgUrl, HARNESS_REDIS: redisUrl } = process.env;

const closers: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Dice = () => number;
type Trouble = { chance: number; cuts: number; readonly dice: Dice };

/** The same call, and it can fail: before its work, or after it. */
const cut =
  (trouble: Trouble) =>
  <In extends unknown[], Out>(call: (...args: In) => Promise<Out>) =>
  async (...args: In) => {
    const maybe = (when: string) => {
      if (trouble.dice() >= trouble.chance) return;
      trouble.cuts += 1;
      throw new Error(`cut ${when}`);
    };
    maybe("before");
    const got = await call(...args);
    maybe("after");
    return got;
  };

const flakyLog = (backend: Resource.Handle<Log>, trouble: Trouble) =>
  resource({
    label: "test.log",
    depends: { backend },
    factory: ({ backend }): Log => {
      const may = cut(trouble);
      return {
        load: may(backend.load),
        commit: may(backend.commit),
        read: may(backend.read),
        pieces: may(backend.pieces),
        outbox: may(backend.outbox),
        sent: may(backend.sent),
        again: may(backend.again),
      };
    },
  });

const flakyQueue = (backend: Resource.Handle<Queue>, trouble: Trouble) =>
  resource({
    label: "test.queue",
    depends: { backend },
    factory: ({ backend }): Queue => {
      const may = cut(trouble);
      return {
        push: may(backend.push),
        take: may(backend.take),
        keep: may(backend.keep),
        held: may(backend.held),
        done: may(backend.done),
        release: backend.release,
      };
    },
  });

const flakyTimers = (backend: Resource.Handle<Timers>, trouble: Trouble) =>
  resource({
    label: "test.timers",
    depends: { backend },
    factory: ({ backend }): Timers => {
      const may = cut(trouble);
      return { set: may(backend.set), due: may(backend.due), drop: may(backend.drop) };
    },
  });

const newFile = async () => join(await mkdtemp(join(tmpdir(), "mix-")), "store.db");

/** One file for the three slots. Each call of `open` is one more server on it. */
const onSqlite = async () => {
  const file = await newFile();
  return {
    open: () => {
      const store = sqlite({ file });
      return { log: store.log, queue: store.queue, timers: store.timers, capsules: [store] };
    },
    flush: undefined,
  };
};

const onBoth = async (pg: string, url: string) => {
  const schema = `test_${crypto.randomUUID()}`;
  const prefix = `{test-${crypto.randomUUID()}}`;
  const client = new RedisClient(url);
  closers.push(async () => client.close());
  return {
    open: () => {
      const a = postgres({ url: pg, schema });
      const b = redis({ url, prefix });
      return { log: a.log, queue: b.queue, timers: b.timers, capsules: [a, b] };
    },
    /** Redis forgets all that it had. */
    flush: async () => {
      const keys = await client.send("KEYS", [`${prefix}*`]);
      if (Array.isArray(keys) && keys.length) await client.send("DEL", keys.map(String));
    },
  };
};

type Mix = Awaited<ReturnType<typeof onSqlite | typeof onBoth>>;

const start = async (mix: Mix, trouble: Trouble, here: string) => {
  const { log, queue, timers, capsules } = mix.open();
  const main = harness({
    log: flakyLog(log, trouble),
    queue: flakyQueue(queue, trouble),
    timers: flakyTimers(timers, trouble),
    names: ["x"],
    here,
    leaseMs: 80,
    waitMs: 100,
    pollMs: 20,
    // A queue that keeps its data needs no help: the outbox alone must do it.
    againMs: mix.flush ? 300 : 3_600_000,
    firstMs: 10,
    mostMs: 40,
    tries: 1000,
  });

  const app = createScope({
    capsules: [exits({ file: process.env.TINKER_EXITS }), ...capsules, main],
  });
  const scope = await app.ready;
  closers.push(() => scope.close());
  return { main, scope };
};

type Server = Awaited<ReturnType<typeof start>>;

/** Says a thing until the server answers. Only a cut is no answer. */
const insist = async <T>(ask: () => Promise<T>): Promise<T> => {
  for (;;) {
    try {
      return await ask();
    } catch (error) {
      if (!String(error).includes("cut")) throw error;
      await wait(2);
    }
  }
};

/** The last words of a thread, and its open turn. */
const saidIn = ({ items, turn }: View) => ({
  through: items.findLast((item) => item.kind === "user")?.seq ?? 0,
  resumed: turn?.end ? undefined : turn?.id,
});

/** A consumer. At random it goes away in a turn, freezes, or says that the turn failed. Each step
 * has the number of its hold. */
const consume = async (server: Server, name: string, dice: Dice, end: AbortSignal) => {
  const { main, scope } = server;
  while (!end.aborted) {
    const got = await insist(() =>
      scope.run(main.take, { input: { consumer: name, agents: ["x"] } }),
    );
    if (got.kind !== "lease") continue;

    const { lease } = got;
    const { thread, number } = lease;
    let count = 0;
    const tell = (...lines: Work[]) => {
      count += 1;
      const input = { lease, count, lines };
      return insist(() => scope.run(main.tell, { input }));
    };
    const now = await insist(() => scope.run(main.view, { input: { thread } }));
    const { through, resumed } = saidIn(now);
    const turn = resumed ?? crypto.randomUUID();
    if (!resumed) await tell({ kind: "turn.open", turn, agent: "x" });

    const fate = dice();
    if (fate < 0.15) continue;
    if (fate < 0.3) await wait(120);
    await tell({ kind: "step.intent", turn, step: `${turn}/${number}` });
    if (fate < 0.5) await tell({ kind: "turn.fault", turn, note: "Full." });
    else await tell({ kind: "turn.close", turn, end: "done", through });
    await insist(() => scope.run(main.leave, { input: { lease } }));
  }
};

const threads = ["a", "b", "c", "d", "e", "f"];

/** What must be true of a log: no gap, holds that only go up, and no line of an old holder. */
const checkLog = (lines: readonly Event[]) => {
  let hold = 0;
  for (const [n, { seq, body }] of lines.entries()) {
    expect(seq).toBe(n + 1);
    if (body.kind === "taken") {
      expect(body.lease).toBeGreaterThan(hold);
      hold = body.lease;
    }
    if (body.kind === "step.intent") expect(body.step.endsWith(`/${hold}`)).toBe(true);
  }
};

const mixes: [string, () => Promise<Mix>][] = [["SQLite", onSqlite]];
if (pgUrl && redisUrl) mixes.push(["Postgres and Redis", () => onBoth(pgUrl, redisUrl)]);

test.each(mixes)(
  "%s: each call can fail, and all words get their turn",
  async (_, open) => {
    const mix = await open();
    const random = makeTestRandom({ seed: 7 });
    const dice: Dice = () => random.next();
    const trouble: Trouble = { chance: 0.08, cuts: 0, dice };
    const end = new AbortController();
    const first = await start(mix, trouble, "one");
    const second = await start(mix, trouble, "two");
    const working = [first, second].flatMap((server, n) =>
      ["p", "q"].map((name) => consume(server, `${name}${n}`, dice, end.signal)),
    );

    const { main, scope } = first;
    for (let n = 0; n < 30; n += 1) {
      const thread = threads[n % threads.length] ?? "a";
      const after = n % 5 ? undefined : 30;
      await insist(() => scope.run(main.send, { input: { thread, text: String(n), after } }));
      if (n === 15) await mix.flush?.();
      await wait(10);
    }
    await wait(500);
    trouble.chance = 0;
    await mix.flush?.();

    const input = (thread: string) => ({ input: { thread, after: 0 } });
    const rest = async () => {
      const views = await Promise.all(
        threads.map((thread) => scope.run(main.view, { input: { thread } })),
      );
      return views.filter(({ items, through, turn, timers }) => {
        const said = items.findLast((item) => item.kind === "user")?.seq ?? 0;
        return said > through || !turn?.end || timers.length > 0;
      });
    };
    await expect.poll(rest, { timeout: 8000, interval: 50 }).toEqual([]);
    end.abort();
    await Promise.all(working);

    const said: string[] = [];
    for (const thread of threads) {
      const lines = await scope.run(main.read, input(thread));
      checkLog(lines);
      said.push(...lines.flatMap(({ body }) => (body.kind === "user" ? [body.text] : [])));
    }
    // A send whose answer was cut is sent again, as a person does. None is missing.
    expect(new Set(said)).toEqual(new Set(Array.from({ length: 30 }, (_, n) => String(n))));
    expect(trouble.cuts).toBeGreaterThan(50);
  },
  20_000,
);
