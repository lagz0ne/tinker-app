import { exits } from "@tinkered/cli/test";
import { createScope } from "@tinkered/core";
import { makeTestClock, memory } from "@tinkered/core/testing";
import { afterEach, expect, test } from "vite-plus/test";

import { harness } from "@/harness/harness.server";
import { mirror } from "@/harness/mirror.server";
import { sqlite } from "@/harness/sqlite.server";
import { workApi } from "@/harness/work";

// The five calls of a consumer, as the server answers them, on a clock that the test moves.

const closers: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

async function boot(token = "right") {
  const clock = makeTestClock({ now: 1000 });
  const store = sqlite({});
  const main = harness({
    log: store.log,
    queue: store.queue,
    timers: store.timers,
    names: ["tinker"],
    leaseMs: 1000,
    waitMs: 5000,
    workToken: "right",
  });
  const server = await createScope({
    clock,
    capsules: [
      exits({ file: process.env.TINKER_EXITS }),
      store,
      main,
      workApi({
        implement: {
          "work.take": main.take,
          "work.beat": main.beat,
          "work.tell": main.tell,
          "work.hand": main.hand,
          "work.save": main.save,
          "work.load": main.load,
          "work.leave": main.leave,
        },
        onStart: [main.consumersOnly],
      }),
      memory.server({ services: [workApi] }),
    ],
  }).ready;
  closers.push(() => server.close());

  const link = mirror({ token });
  const consumer = await createScope({
    capsules: [
      exits({ file: process.env.TINKER_EXITS }),
      memory.client({ peer: server, meta: link.meta }),
      link,
      workApi({ remote: memory.client }),
    ],
  }).ready;
  closers.push(() => consumer.close());

  return {
    clock,
    server,
    consumer,
    say: (thread: string, agent?: string) =>
      server.run(main.send, { input: { thread, text: "Hi", agent } }),
    take: (name: string, agents = ["tinker"]) =>
      consumer.run(workApi["work.take"], { input: { consumer: name, agents } }),
    kinds: async (thread: string) => {
      const lines = await server.run(main.read, { input: { thread, after: 0 } });
      return lines.map(({ body }) => body.kind);
    },
  };
}

type Live = Awaited<ReturnType<typeof boot>>;

/** A take that must get a thread. */
const taken = async (live: Live, name: string) => {
  const got = await live.take(name);
  if (got.kind !== "lease") throw new Error("no thread was free");
  return got;
};

const open = { kind: "turn.open" as const, turn: "1", agent: "tinker" };

test("a take gives a thread with a number; the same tell twice is on the log once", async () => {
  const live = await boot();
  await live.say("t");
  const got = await taken(live, "a");
  expect(got).toEqual({
    kind: "lease",
    lease: { thread: "t", number: 1 },
    ms: 1000,
    agent: "tinker",
    key: expect.any(String),
  });

  const tell = { input: { lease: got.lease, count: 1, lines: [open] } };
  expect(await live.consumer.run(workApi["work.tell"], tell)).toEqual({ kind: "told", seq: 3 });
  expect(await live.consumer.run(workApi["work.tell"], tell)).toEqual({ kind: "told", seq: 3 });
  expect(await live.kinds("t")).toEqual(["user", "taken", "turn.open"]);
});

test("a beat keeps a thread; without it another takes it, and the old number is refused", async () => {
  const live = await boot();
  await live.say("t");
  const { lease } = await taken(live, "a");

  live.clock.advance(900);
  expect(await live.consumer.run(workApi["work.beat"], { input: { lease } })).toEqual({
    kind: "held",
  });

  const next = live.take("b");
  live.clock.advance(900);
  await new Promise((r) => setTimeout(r, 20));
  expect(await live.kinds("t")).toEqual(["user", "taken"]);
  live.clock.advance(100);
  expect(await next).toMatchObject({ kind: "lease", lease: { thread: "t", number: 2 } });

  const late = { lease, count: 1, lines: [open] };
  const task = { lease, call: "c", agent: "tinker", task: "Go" };
  expect(await live.consumer.run(workApi["work.beat"], { input: { lease } })).toEqual({
    kind: "gone",
  });
  expect(await live.consumer.run(workApi["work.tell"], { input: late })).toEqual({ kind: "gone" });
  expect(await live.consumer.run(workApi["work.hand"], { input: task })).toEqual({ kind: "gone" });
  expect(await live.consumer.run(workApi["work.leave"], { input: { lease } })).toEqual({
    kind: "gone",
  });
  expect(await live.kinds("t")).toEqual(["user", "taken", "taken"]);
});

test("a consumer whose lease ran out while its take waited does not get that thread back", async () => {
  const live = await boot();
  await live.say("t");
  await taken(live, "a");
  const waiting = live.take("a");
  await new Promise((r) => setTimeout(r, 20));
  live.clock.advance(1000);
  await new Promise((r) => setTimeout(r, 20));
  expect(await live.kinds("t")).toEqual(["user", "taken"]);

  expect(await live.take("a")).toMatchObject({ kind: "lease", lease: { number: 2 } });
  live.clock.advance(5000);
  expect(await waiting).toEqual({ kind: "none" });
});

test("a thread given back is free at once, and only for an agent that the taker has", async () => {
  const live = await boot();
  await live.say("t");
  const { lease } = await taken(live, "a");

  const other = live.take("b", ["codex"]);
  const next = live.take("b");
  expect(await live.consumer.run(workApi["work.leave"], { input: { lease } })).toEqual({
    kind: "left",
  });
  expect(await next).toMatchObject({ kind: "lease", lease: { thread: "t", number: 3 } });

  live.clock.advance(5000);
  expect(await other).toEqual({ kind: "none" });
});

test("a task for another agent is one thread, also when it is sent twice", async () => {
  const live = await boot();
  await live.say("t");
  const { lease } = await taken(live, "a");
  const task = { input: { lease, call: "c", agent: "tinker", task: "Go" } };
  const handed = { kind: "handed", thread: "t~c" };
  expect(await live.consumer.run(workApi["work.hand"], task)).toEqual(handed);
  expect(await live.consumer.run(workApi["work.hand"], task)).toEqual(handed);
  expect(await live.kinds("t~c")).toEqual(["user"]);

  const nobody = { input: { ...task.input, call: "d", agent: "codex" } };
  expect(await live.consumer.run(workApi["work.hand"], nobody)).toEqual({ kind: "no-agent" });
});

test("a consumer with a wrong token is refused", async () => {
  const live = await boot("wrong");
  await live.say("t");
  await expect(live.take("a")).rejects.toMatchObject({ fault: "refused" });
  expect(await live.kinds("t")).toEqual(["user"]);
});
