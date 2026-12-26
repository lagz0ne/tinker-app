import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { exits } from "@tinkered/cli/test";
import { createScope } from "@tinkered/core";
import { afterEach, describe, expect, test } from "vite-plus/test";

import { postgres } from "@/harness/postgres.server";
import { redis } from "@/harness/redis.server";
import type { Commit, Log, Queue, Timers } from "@/harness/slots";
import { sqlite } from "@/harness/sqlite.server";

// What each backend of a slot must do. One set of tests for all of them, and always with two
// servers on one store. SQLite is always there. Postgres and Redis join when the run has their
// addresses: HARNESS_POSTGRES and HARNESS_REDIS.

const { HARNESS_POSTGRES: pgUrl, HARNESS_REDIS: redisUrl } = process.env;

const closers: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One more server on a store. */
type Open<T> = () => Promise<T>;
type Kind<T> = readonly [name: string, fresh: () => Promise<Open<T>>];

const newFile = async () => join(await mkdtemp(join(tmpdir(), "slots-")), "store.db");
const newPrefix = () => `{test-${crypto.randomUUID()}}`;

const openSqlite = async (file: string) => {
  const store = sqlite({ file });
  const capsules = [exits({ file: process.env.TINKER_EXITS }), store];
  const scope = await createScope({ capsules }).ready;
  closers.push(() => scope.close());
  return { scope, store };
};

const openPostgres = async (url: string, schema: string) => {
  const store = postgres({ url, schema });
  const scope = await createScope({ capsules: [store] }).ready;
  closers.push(() => scope.close());
  return scope.resolve(store.log);
};

const openRedis = async (url: string, prefix: string) => {
  const store = redis({ url, prefix });
  const scope = await createScope({ capsules: [store] }).ready;
  closers.push(() => scope.close());
  return { scope, store };
};

const logs: Kind<Log>[] = [
  [
    "sqlite",
    async () => {
      const file = await newFile();
      return async () => {
        const { scope, store } = await openSqlite(file);
        return scope.resolve(store.log);
      };
    },
  ],
];

const queues: Kind<Queue>[] = [
  [
    "sqlite",
    async () => {
      const file = await newFile();
      return async () => {
        const { scope, store } = await openSqlite(file);
        return scope.resolve(store.queue);
      };
    },
  ],
];

const alarms: Kind<Timers>[] = [
  [
    "sqlite",
    async () => {
      const file = await newFile();
      return async () => {
        const { scope, store } = await openSqlite(file);
        return scope.resolve(store.timers);
      };
    },
  ],
];

if (pgUrl) {
  logs.push([
    "postgres",
    async () => {
      const schema = `test_${crypto.randomUUID()}`;
      return () => openPostgres(pgUrl, schema);
    },
  ]);
}

if (redisUrl) {
  queues.push([
    "redis",
    async () => {
      const prefix = newPrefix();
      return async () => {
        const { scope, store } = await openRedis(redisUrl, prefix);
        return scope.resolve(store.queue);
      };
    },
  ]);
  alarms.push([
    "redis",
    async () => {
      const prefix = newPrefix();
      return async () => {
        const { scope, store } = await openRedis(redisUrl, prefix);
        return scope.resolve(store.timers);
      };
    },
  ]);
}

/** Two servers on one new store. */
const pair = async <T>(fresh: () => Promise<Open<T>>) => {
  const open = await fresh();
  return [await open(), await open()] as const;
};

const words = (thread: string, seq: number, text = "Hi") => ({
  thread,
  seq,
  at: 1_800_000_000_000,
  body: { kind: "user" as const, text },
});

describe.each(logs)("log on %s", (_, fresh) => {
  test("a change is there whole; a second one on the same `rev` writes nothing", async () => {
    const [a, b] = await pair(fresh);
    const thread = crypto.randomUUID();
    const key = `queue/${thread}`;
    const job = { kind: "queue" as const, thread, agent: "x" };
    expect(await a.load(thread)).toBeUndefined();

    const first: Commit = {
      thread,
      rev: 0,
      state: { n: 1, text: "half \ud83d and a \u0000" },
      lines: [words(thread, 1), words(thread, 2)],
      put: [{ key, job }],
      over: [],
    };
    const both = await Promise.all([a.commit(first), b.commit(first)]);
    expect(both.filter(Boolean)).toHaveLength(1);
    expect(await b.load(thread)).toEqual({ rev: 1, state: first.state });
    expect(await b.read({ thread, after: 0 })).toMatchObject(first.lines);
    expect(await b.read({ thread, after: 1 })).toMatchObject([{ seq: 2 }]);

    const late = { ...first, rev: 2, lines: [words(thread, 3)], over: [key], put: [] };
    expect(await a.commit(late)).toBe(false);
    expect(await a.read({ thread, after: 2 })).toEqual([]);

    const mine = async () => (await b.outbox(100)).filter((post) => post.key === key);
    expect(await mine()).toEqual([{ key, rev: 1, job }]);
  });

  test("40 writers on two servers, and no line is lost", async () => {
    const pairOf = await pair(fresh);
    const thread = crypto.randomUUID();
    const write = async (log: Log, text: string) => {
      for (;;) {
        const { rev = 0 } = (await log.load(thread)) ?? {};
        const lines = [words(thread, rev + 1, text)];
        if (await log.commit({ thread, rev, state: {}, lines, put: [], over: [] })) return;
      }
    };

    await Promise.all(
      Array.from({ length: 40 }, (_, n) => write(n % 2 ? pairOf[0] : pairOf[1], String(n))),
    );
    const lines = (await pairOf[0].read({ thread, after: 0 })).map((line) => JSON.stringify(line));
    expect(lines).toHaveLength(40);
    expect(new Set(lines.map((line) => /"text":"(\d+)"/.exec(line)?.[1])).size).toBe(40);
  });

  test("a job stays until it is sent, and one that changed since then too", async () => {
    const [a, b] = await pair(fresh);
    const thread = crypto.randomUUID();
    const key = `queue/${thread}`;
    const put = (agent: string) => [{ key, job: { kind: "queue" as const, thread, agent } }];
    const mine = async () => (await b.outbox(100)).filter((post) => post.key === key);
    const change = { thread, state: {}, lines: [], over: [] };

    await a.commit({ ...change, rev: 0, put: put("x") });
    const old = await mine();
    await a.commit({ ...change, rev: 1, put: put("y") });
    await b.sent(old);
    expect(await mine()).toMatchObject([{ rev: 2, job: { agent: "y" } }]);
    await b.sent(await mine());
    expect(await mine()).toEqual([]);

    await a.again();
    expect(await mine()).toMatchObject([{ job: { agent: "y" } }]);
    await a.commit({ ...change, rev: 2, put: [], over: [key] });
    expect(await mine()).toEqual([]);
  });

  test("a piece takes the place of each one from there on, and they come in order", async () => {
    const [a, b] = await pair(fresh);
    const thread = crypto.randomUUID();
    const save = async (part: string, at: number, text: string) => {
      const { rev = 0 } = (await a.load(thread)) ?? {};
      const piece = { session: "s", part, at, text };
      await a.commit({ thread, rev, state: {}, lines: [], put: [], over: [], piece });
    };

    // The halves of one character can be in two pieces. A part with a capital comes first.
    for (const [part, at, text] of [
      ["", 0, "one"],
      ["", 3, "cut"],
      ["", 3, "\ud83d"],
      ["", 4, "\ude00"],
      ["b", 0, "b"],
      ["B", 0, "B"],
    ] as const) {
      await save(part, at, text);
    }

    const from = { thread, session: "s", after: { part: "", at: -1 } };
    const all = [
      { part: "", at: 0, text: "one" },
      { part: "", at: 3, text: "\ud83d" },
      { part: "", at: 4, text: "\ude00" },
      { part: "B", at: 0, text: "B" },
      { part: "b", at: 0, text: "b" },
    ];
    expect(await b.pieces({ ...from, most: 9 })).toEqual(all);
    expect(await b.pieces({ ...from, after: { part: "", at: 4 }, most: 1 })).toEqual([all[3]]);
    expect(await b.pieces({ ...from, session: "other", most: 9 })).toEqual([]);
  });
});

describe.each(queues)("queue on %s", (_, fresh) => {
  test("60 takers on two servers, 20 threads: each thread goes to one", async () => {
    const [a, b] = await pair(fresh);
    const threads = Array.from({ length: 20 }, (_, n) => `t${n}`);
    for (const thread of [...threads, ...threads]) await a.push({ thread, agent: "x" });

    const by = { holder: "h", agents: ["x"], ms: 5000 };
    const got = await Promise.all(Array.from({ length: 60 }, (_, n) => (n % 2 ? a : b).take(by)));
    const items = got.flatMap((item) => (item.kind === "item" ? [item.thread] : []));
    expect(items.toSorted()).toEqual(threads.toSorted());
    const none = got.find((item) => item.kind === "none");
    expect(none?.kind === "none" && none.next).toBeGreaterThan(3000);
  });

  test("the oldest first, and only for an agent that the taker has", async () => {
    const [a, b] = await pair(fresh);
    await a.push({ thread: "one", agent: "x" });
    await a.push({ thread: "two", agent: "y" });
    await a.push({ thread: "three", agent: "x" });

    const by = { holder: "h", ms: 5000 };
    expect(await b.take({ ...by, agents: ["z"] })).toMatchObject({ kind: "none" });
    expect(await b.take({ ...by, agents: ["y"] })).toMatchObject({ thread: "two" });
    // A thread that no one holds moves to another agent, and keeps its place.
    await a.push({ thread: "one", agent: "y" });
    expect(await b.take({ ...by, agents: ["x"] })).toMatchObject({ thread: "three" });
    expect(await b.take({ ...by, agents: ["x", "y"] })).toMatchObject({ thread: "one" });
  });

  test("a push while a thread is held makes it free again after the hold", async () => {
    const [a, b] = await pair(fresh);
    const by = { holder: "h", agents: ["x", "y"], ms: 5000 };
    const hold = async () => {
      const item = await b.take(by);
      if (item.kind !== "item") throw new Error("no thread was free");
      return item;
    };
    await a.push({ thread: "t", agent: "x" });
    const first = await hold();
    expect(first.lapsed).toBeUndefined();
    await a.push({ thread: "t", agent: "y" });
    expect(await a.take(by)).toMatchObject({ kind: "none" });

    await a.done({ ...first, again: false });
    const second = await hold();
    expect(second.receipt).not.toBe(first.receipt);
    // An old receipt ends nothing, and keeps nothing.
    await a.done({ ...first, again: false });
    expect(await a.keep({ ...first, ms: 5000 })).toBe(false);
    expect(await a.held(first)).toBe(false);
    expect(await a.held(second)).toBe(true);

    await a.done({ ...second, again: true });
    const third = await hold();
    await a.done({ ...third, again: false });
    expect(await a.take(by)).toEqual({ kind: "none", next: undefined });
  });

  test("a hold runs out unless its holder keeps it, or its holder is let go", async () => {
    const [a, b] = await pair(fresh);
    const by = { holder: "h", agents: ["x"], ms: 200 };
    const hold = async () => {
      const item = await b.take(by);
      if (item.kind !== "item") throw new Error("no thread was free");
      return item;
    };
    await a.push({ thread: "t", agent: "x" });
    const first = await hold();
    await wait(120);
    expect(await a.keep({ ...first, ms: 200 })).toBe(true);
    await wait(120);
    expect(await a.take(by)).toMatchObject({ kind: "none" });
    await wait(100);
    expect(await a.held(first)).toBe(false);
    // Late, but no one took it: the hold can go on.
    expect(await a.keep({ ...first, ms: 100 })).toBe(true);
    await wait(120);

    const second = await hold();
    expect(second.lapsed).toBeGreaterThanOrEqual(0);
    expect(second.lapsed).toBeLessThan(100);
    expect(await a.keep({ ...first, ms: 5000 })).toBe(false);

    await a.release("other");
    expect(await a.held(second)).toBe(true);
    await a.release("h");
    expect(await a.held(second)).toBe(false);
    expect((await hold()).lapsed).toBeLessThan(100);
  });
});

describe.each(alarms)("timers on %s", (_, fresh) => {
  test("an alarm comes at its time, stays until it is dropped, and never moves", async () => {
    const [a, b] = await pair(fresh);
    const now = Date.now();
    const soon = { thread: "t", id: "soon" };
    const later = { thread: "t", id: "later" };
    await a.set({ ...later, at: now + 60_000 });
    await a.set({ ...soon, at: now + 80 });
    await b.set({ ...soon, at: now + 70_000 });
    const before = await b.due(10);
    expect(before.due).toEqual([]);
    expect(before.next).toBeLessThanOrEqual(80);

    await wait(100);
    for (const timers of [a, b]) expect((await timers.due(10)).due).toEqual([soon]);
    await a.drop(soon);
    const after = await b.due(10);
    expect(after.due).toEqual([]);
    expect(after.next).toBeGreaterThan(50_000);
  });
});
