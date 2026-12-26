import type { SessionStore } from "@anthropic-ai/claude-agent-sdk";
import { runSessionStoreConformance } from "@anthropic-ai/claude-agent-sdk/testing";
import { exits } from "@tinkered/cli/test";
import { createScope, operation } from "@tinkered/core";
import { memory } from "@tinkered/core/testing";
import { afterEach, expect, test } from "vite-plus/test";

import { type Agent, type Ended, turnShape } from "@/harness/agent.server";
import { openStore } from "@/harness/claude-session.server";
import { harnessApi } from "@/harness/contract";
import { harness } from "@/harness/harness.server";
import { journal } from "@/harness/journal.server";
import { mirror } from "@/harness/mirror.server";
import { sqlite } from "@/harness/sqlite.server";
import { type Piece, pieceSize, workApi } from "@/harness/work";
import { worker } from "@/harness/worker.server";

// The copy of an outside agent's session on the server: who may write it, and what comes back.

const closers: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

/** An agent that holds its thread until the end of the test. */
const holder: Agent = operation({
  label: "test.holder",
  input: turnShape,
  run: async (_, { input: { until } }): Promise<Ended> => {
    await new Promise((done) => until.addEventListener("abort", done, { once: true }));
    return { kind: "stopped" };
  },
});

/** The server, and a consumer in a scope of its own that holds the threads of `hold`. */
async function boot() {
  const store = sqlite({});
  const main = harness({
    log: store.log,
    queue: store.queue,
    timers: store.timers,
    names: ["holder"],
    waitMs: 100,
    workToken: "right",
  });
  const server = await createScope({
    capsules: [
      exits({ file: process.env.TINKER_EXITS }),
      store,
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
        agents: [holder],
        names: ["holder"],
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
      journal,
    ],
  }).ready;
  closers.push(() => consumer.close());

  const kinds = async (thread: string) => {
    const lines = await server.run(main.read, { input: { thread, after: 0 } });
    return lines.map((line) => line.body.kind);
  };
  const hold = async (thread: string) => {
    if ((await kinds(thread)).length) return;
    await server.run(main.send, { input: { thread, text: "Hi" } });
    const end = Date.now() + 5000;
    while (!(await kinds(thread)).includes("turn.open")) {
      if (Date.now() > end) throw new Error("timed out");
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  return {
    main,
    server,
    hold,
    open: (thread: string, session?: string) =>
      consumer.run(openStore, { input: { thread, session } }),
    keyOf: (thread: string) => consumer.run(worker.modelKey, { input: { thread } }),
    save: (thread: string, session: string, piece: Piece) =>
      consumer.run(worker.saveSession, { input: { thread, session, piece } }),
  };
}

type Live = Awaited<ReturnType<typeof boot>>;

/** The store as the SDK's own tests use it: each folder is a thread, and each read is a new start
 * of the program, so it sees only what the server has. */
const fresh = (live: Live): SessionStore => {
  const stores = new Map<string, SessionStore>();
  const again = async (thread: string, session: string) => {
    await live.hold(thread);
    return (await live.open(thread, session)).store;
  };
  return {
    append: async (key, entries) => {
      const store = stores.get(key.projectKey) ?? (await again(key.projectKey, key.sessionId));
      stores.set(key.projectKey, store);
      await store.append(key, entries);
    },
    load: async (key) => (await again(key.projectKey, key.sessionId)).load(key),
    listSubkeys: async (key) =>
      (await (await again(key.projectKey, key.sessionId)).listSubkeys?.(key)) ?? [],
  };
};

runSessionStoreConformance(async () => fresh(await boot()), { test });

test("a line larger than one message comes back whole, next to small ones", async () => {
  const live = await boot();
  await live.hold("t");
  // A character of two halves, at each place where a piece can end.
  const large = { type: "user", uuid: "2", text: "😀".repeat(pieceSize) };
  const lines = [{ type: "user", uuid: "1" }, large, { type: "user", uuid: "3" }];
  const { store } = await live.open("t");
  await store.append({ projectKey: "p", sessionId: "s" }, lines);

  const again = await live.open("t", "s");
  expect(again.ids).toEqual(new Set(["1", "2", "3", undefined]));
  expect(await again.store.load({ projectKey: "other", sessionId: "s" })).toEqual(lines);
});

test("a line that a crash cut is not there, and the next one takes its place", async () => {
  const live = await boot();
  await live.hold("t");
  const key = { projectKey: "p", sessionId: "s" };
  const one = `${JSON.stringify({ type: "user", uuid: "1" })}\n`;
  await live.save("t", "s", { part: "", at: 0, text: one });
  await live.save("t", "s", { part: "", at: one.length, text: '{"type":"us' });

  const { store } = await live.open("t", "s");
  expect(await store.load(key)).toEqual([{ type: "user", uuid: "1" }]);
  await store.append(key, [{ type: "assistant", uuid: "2" }]);
  expect(await (await live.open("t", "s")).store.load(key)).toEqual([
    { type: "user", uuid: "1" },
    { type: "assistant", uuid: "2" },
  ]);
});

test("words that steered a turn count as had, by the id that they were sent with", async () => {
  const live = await boot();
  await live.hold("t");
  const { store, found } = await live.open("t");
  expect(found).toBe(false);

  const steer = { type: "attachment", uuid: "1", attachment: { source_uuid: "sent" } };
  await store.append({ projectKey: "p", sessionId: "s" }, [steer]);
  expect(await live.open("t", "s")).toMatchObject({ found: true, ids: new Set(["1", "sent"]) });
});

test("an old lease can neither write nor read the session", async () => {
  const live = await boot();
  await live.hold("t");
  await live.save("t", "s", { part: "", at: 0, text: '{"type":"user"}\n' });
  const lease = { thread: "t", number: 1 };
  await live.server.run(live.main.leave, { input: { lease } });

  const piece = { part: "", at: 0, text: "late" };
  expect(
    await live.server.run(live.main.save, { input: { lease, session: "s", ...piece } }),
  ).toEqual({ kind: "gone" });
  const after = { part: "", at: -1 };
  expect(await live.server.run(live.main.load, { input: { lease, session: "s", after } })).toEqual({
    kind: "gone",
  });

  // The consumer takes it again, under a number of its own, and the session is still whole.
  const again = () => live.open("t", "s").catch(() => undefined);
  await expect.poll(again).toMatchObject({ found: true });
  await expect(live.save("nobody", "s", piece)).rejects.toThrow("does not hold nobody");
});

test("a consumer has a key for the model only for a thread that it holds", async () => {
  const live = await boot();
  await live.hold("t");
  await live.hold("u");

  expect(live.keyOf("t")).toMatch(/^[\w-]+\.[0-9a-f-]{36}$/);
  expect(live.keyOf("t")).not.toBe(live.keyOf("u"));
  expect(() => live.keyOf("nobody")).toThrow("does not hold nobody");
});
