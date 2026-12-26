import { exits } from "@tinkered/cli/test";
import { createScope, data, operation } from "@tinkered/core";
import { memory } from "@tinkered/core/testing";
import { afterEach, expect, test } from "vite-plus/test";

import { type Agent, type Ended, turnShape } from "@/harness/agent.server";
import { harnessApi } from "@/harness/contract";
import { harness } from "@/harness/harness.server";
import { journal } from "@/harness/journal.server";
import { mirror } from "@/harness/mirror.server";
import { workApi } from "@/harness/work";
import { worker } from "@/harness/worker.server";

// A consumer in a scope of its own, joined to the server over `memory`: what it does with its
// lease while an agent works.

const closers: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

const until = async (ok: () => boolean) => {
  const end = Date.now() + 5000;
  while (!ok()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
};

/** What the agent saw: a start, and how it ended. */
const seen = data<readonly string[]>({ label: "test.seen", initial: [] });

/** An agent that works for 400 ms, unless its thread is taken away. */
const slow: Agent = operation({
  label: "test.slow",
  input: turnShape,
  depends: { seen: seen.atScope.controller, write: worker.write },
  run: async ({ seen, write }, { input: { thread, turn, until }, clock }): Promise<Ended> => {
    seen.update((all) => [...all, "start"]);
    await clock.sleep(400, until).catch(() => undefined);

    const line = { kind: "step.intent" as const, turn, step: `${turn}.1` };
    const wrote = await write.settle({ input: { thread, line } });
    seen.update((all) => [...all, wrote.status]);
    return { kind: "done", through: 1 };
  },
});

async function boot(leaseMs = 150) {
  const main = harness({ names: ["slow"], leaseMs, waitMs: 1000, workToken: "right" });
  const server = await createScope({
    capsules: [
      exits({ file: process.env.TINKER_EXITS }),
      journal({ file: ":memory:" }),
      main,
      harnessApi({
        implement: {
          "thread.events": main.events,
          "thread.send": main.send,
          "surface.act": main.act,
          "wait.end": main.endWait,
        },
      }),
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
      memory.server({ services: [harnessApi, workApi] }),
    ],
  }).ready;
  closers.push(() => server.close());

  const link = mirror({ token: "right" });
  const consumer = await createScope({
    capsules: [
      exits({ file: process.env.TINKER_EXITS }),
      worker({
        consumer: "a",
        agents: [slow],
        names: ["slow"],
        take: workApi["work.take"],
        beat: workApi["work.beat"],
        tell: workApi["work.tell"],
        hand: workApi["work.hand"],
        save: workApi["work.save"],
        load: workApi["work.load"],
        leave: workApi["work.leave"],
        follow: link.follow,
      }),
      memory.client({ peer: server, meta: link.meta }),
      harnessApi({ remote: memory.client }),
      workApi({ remote: memory.client }),
      link,
      journal({ file: ":memory:" }),
    ],
  }).ready;
  closers.push(() => consumer.close());

  server.run(main.send, { input: { thread: "t", text: "Hi" } });
  await until(() => consumer.resolve(seen).length === 1);
  return {
    main,
    server,
    seen: () => consumer.resolve(seen),
    lines: () => server.run(journal.read, { input: { thread: "t", after: 0 } }),
  };
}

test("work longer than a lease keeps the thread by its beats", async () => {
  const live = await boot();
  await until(() => live.lines().some((line) => line.body.kind === "turn.close"));

  expect(live.seen()).toEqual(["start", "success"]);
  expect(live.lines().map((line) => line.body.kind)).toEqual([
    "user",
    "taken",
    "turn.open",
    "step.intent",
    "turn.close",
  ]);
});

test("a thread taken away stops the agent, and its line never gets to the log", async () => {
  const live = await boot();
  const lease = { thread: "t", number: 1 };
  expect(await live.server.run(live.main.leave, { input: { lease } })).toEqual({ kind: "left" });
  await until(() => live.lines().some((line) => line.body.kind === "turn.close"));

  // The same consumer took it again, under a new number, and went on with the same turn.
  expect(live.seen()).toEqual(["start", "failed", "start", "success"]);
  const kinds = live.lines().map((line) => line.body.kind);
  expect(kinds.filter((kind) => kind === "taken")).toHaveLength(2);
  expect(kinds.filter((kind) => kind === "turn.open")).toHaveLength(1);
  expect(kinds.filter((kind) => kind === "step.intent")).toHaveLength(1);
});

test("a thread that another consumer holds: the next beat says so, and the agent stops", async () => {
  const live = await boot();
  const lease = { thread: "t", number: 1 };
  const left = live.server.run(live.main.leave, { input: { lease } });
  const next = live.server.run(live.main.take, { input: { consumer: "b", agents: ["slow"] } });
  expect(await left).toEqual({ kind: "left" });
  expect(await next).toMatchObject({ kind: "lease", lease: { thread: "t", number: 3 } });

  await until(() => live.seen().length === 2);
  expect(live.seen()).toEqual(["start", "failed"]);
  expect(live.lines().some((line) => line.body.kind === "step.intent")).toBe(false);
});

test("a server that is gone: a line tries again until the lease ends, then the agent stops", async () => {
  const live = await boot(600);
  await live.server.close();
  await until(() => live.seen().length === 2);
  expect(live.seen()).toEqual(["start", "failed"]);
});
