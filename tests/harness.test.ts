import { exits } from "@tinkered/cli/test";
import { createScope, data, operation } from "@tinkered/core";
import type { Scope } from "@tinkered/core";
import { memory } from "@tinkered/core/testing";
import { afterEach, expect, test } from "vite-plus/test";

import { harnessPage } from "@/harness/client";
import { type Act, harnessApi } from "@/harness/contract";
import { harness } from "@/harness/harness.server";
import { journal } from "@/harness/journal.server";
import { type Answer, askShape, type Message, type Model } from "@/harness/model.server";
import { ownAgent } from "@/harness/own.server";
import { script, scriptCards } from "@/harness/script.server";
import { sqlite } from "@/harness/sqlite.server";
import { actText, segments } from "@/harness/surface";
import { emptyView } from "@/harness/view";
import { worker } from "@/harness/worker.server";

// The harness as the cmd installs it, with the scripted model, over `memory`.

const closers: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

/** A question with one button. */
const question = {
  spec: {
    root: "yes",
    elements: {
      yes: {
        type: "Button",
        props: { label: "Approve" },
        on: { press: { action: "approve", params: {} } },
        children: [],
      },
    },
  },
};

const until = async (ok: () => boolean | Promise<boolean>) => {
  const end = Date.now() + 8000;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
};

/** The server on the scripted model, or on the model a test gives. `bytes` counts the wire. */
async function boot({ paceMs = 1, brain }: { paceMs?: number; brain?: Model } = {}) {
  const wire = { bytes: 0 };
  const codec = {
    serialize: (value: unknown) => {
      const text = JSON.stringify(value ?? null);
      wire.bytes += text.length;
      return text;
    },
    deserialize: (text: string) => JSON.parse(text) as unknown,
  };
  const model = script({ paceMs });
  const own = ownAgent({
    model: brain ?? model.think,
    tools: [model.readUsage, model.changePlan],
    cards: scriptCards,
  });
  const names = ["tinker"];
  const store = sqlite({});
  const main = harness({
    log: store.log,
    queue: store.queue,
    timers: store.timers,
    names,
    firstMs: 20,
  });
  const inside = worker({
    consumer: "server",
    agents: [own.turn],
    names,
    take: main.take,
    beat: main.beat,
    tell: main.tell,
    hand: main.hand,
    save: main.save,
    load: main.load,
    leave: main.leave,
    follow: main.follow,
  });
  const server = await createScope({
    capsules: [
      exits({ file: process.env.TINKER_EXITS }),
      store,
      journal,
      model,
      own,
      inside,
      main,
      harnessApi({
        implement: {
          "thread.events": main.events,
          "thread.send": main.send,
          "surface.act": main.act,
          "wait.end": main.endWait,
        },
      }),
      memory.server({ services: [harnessApi], codec }),
    ],
  }).ready;
  closers.push(() => server.close());

  const tab = await createScope({
    capsules: [
      exits({ file: process.env.TINKER_EXITS }),
      memory.client({ peer: server, codec }),
      harnessApi({ remote: memory.client }),
      harnessPage,
    ],
  }).ready;
  closers.push(() => tab.close());
  return { main, server, tab, wire };
}

/** The page's own view of a thread. */
const follow = (tab: Scope.Handle, thread: string) => {
  tab.run(harnessPage.open, { input: { thread } });
  const seen = tab.resolve(harnessPage.threads.of({ id: thread }));
  seen.watch(() => undefined);
  return {
    get view() {
      return seen.get()?.view ?? emptyView;
    },
    call: (name: string) =>
      seen.get()?.view.items.findLast((i) => i.kind === "call" && i.name === name),
    /** No turn runs, and none waits. */
    get over() {
      const { turn, through, items } = seen.get()?.view ?? emptyView;
      const said = items.findLast((i) => i.kind === "user");
      return turn?.end !== undefined && said?.kind === "user" && through >= said.seq;
    },
    get last() {
      return seen.get()?.view.items.at(-1);
    },
  };
};

const say = (tab: Scope.Handle, thread: string, text: string, agent?: string) =>
  tab.run(harnessApi["thread.send"], { input: { thread, text, agent } });

const tap = (tab: Scope.Handle, block: string | undefined, act: Act) =>
  tab.run(harnessApi["surface.act"], { input: { thread: "t", block: block ?? "", act } });

const pro: Act = { action: "choose", params: { value: "Pro" } };
const yes: Act = { action: "approve", params: {} };

test("the loop: a shown surface, a pick, a question, an answer that comes back typed", async () => {
  const { tab } = await boot();
  const seen = follow(tab, "t");
  expect(await say(tab, "t", "Show me the plans")).toEqual({ kind: "sent", seq: 1 });
  await until(() => seen.over);

  // No one waits for a pick on a shown surface: it is a submission, with its text form.
  const block = `${seen.last?.id}#0`;
  expect(await tap(tab, `${seen.last?.id}#1`, pro)).toEqual({ kind: "gone" });
  expect(await tap(tab, block, pro)).toEqual({ kind: "sent" });
  expect(await tap(tab, block, pro)).toEqual({ kind: "used" });

  // A question waits: the action is the call's own result.
  await until(() => seen.call("ui_ask") !== undefined);
  expect(await tap(tab, seen.call("ui_ask")?.id, yes)).toEqual({ kind: "answered" });
  expect(await tap(tab, seen.call("ui_ask")?.id, yes)).toEqual({ kind: "used" });
  await until(() => seen.over);
  expect(seen.call("ui_ask")).toMatchObject({ end: "done", result: yes });
  expect(seen.call("plan.change")).toMatchObject({ result: { plan: "Pro", changed: true } });
});

test("typed text in place of a tap ends the question, and the model reads the text", async () => {
  const { tab } = await boot();
  const seen = follow(tab, "t");
  await say(tab, "t", "I chose: Team");
  await until(() => seen.call("ui_ask") !== undefined);
  await say(tab, "t", "Wait, not yet");
  await until(() => seen.over);

  expect(seen.call("ui_ask")).toMatchObject({ end: "interrupted" });
  expect(seen.last).toMatchObject({ text: "You said: Wait, not yet" });
  expect(await tap(tab, seen.call("ui_ask")?.id, yes)).toEqual({ kind: "used" });
});

test("words for a busy turn steer it: one turn, one more model call", async () => {
  const { main, server, tab } = await boot({ paceMs: 5 });
  const seen = follow(tab, "t");
  await say(tab, "t", "one two three four five six seven eight nine ten");
  await until(() => seen.last?.kind === "step");
  await say(tab, "t", "and eleven");
  await until(() => seen.over);

  const lines = await server.run(main.read, { input: { thread: "t", after: 0 } });
  expect(lines.filter((line) => line.body.kind === "turn.open")).toHaveLength(1);
  expect(seen.last).toMatchObject({ text: "You said: and eleven" });
});

test("a delegate call runs another agent in a thread of its own, and takes its last reply", async () => {
  const { tab } = await boot();
  const seen = follow(tab, "t");
  await say(tab, "t", "Please delegate it");
  await until(() => seen.over);

  const child = follow(tab, `t~${seen.call("delegate")?.id}`);
  expect(child.call("usage.read")).toMatchObject({ end: "done", result: { seats: 7, of: 10 } });
  expect(seen.call("delegate")).toMatchObject({
    end: "done",
    result: 'The call gave this back: {"seats":7,"of":10}',
  });

  await say(tab, "t", "Please delegate it to claude");
  await until(() => seen.over);
  expect(seen.call("delegate")).toMatchObject({
    end: "failed",
    result: "There is no such agent.",
  });
});

test("an agent that is not there is refused, with the names that are", async () => {
  const { tab } = await boot();
  expect(await say(tab, "t", "Hello", "codex")).toEqual({ kind: "no-agent", agents: ["tinker"] });
});

/** A model that a test drives: it gives each reply in turn, and keeps what it was asked. */
const heard = data<readonly (readonly Message[])[]>({ label: "test.heard", initial: [] });

const replies: Record<number, { text: string; calls: { name: string; input: unknown }[] }> = {
  0: {
    text: "Trying.",
    calls: [
      { name: "ui_ask", input: { spec: { root: "gone", elements: {} } } },
      { name: "rocket.launch", input: {} },
      { name: "plan.change", input: { plan: 7 } },
      { name: "delegate", input: "do it" },
    ],
  },
  1: { text: "Asking.", calls: [{ name: "ui_ask", input: question }] },
  2: { text: "Thanks.", calls: [] },
};

const brain: Model = operation({
  label: "test.brain",
  input: askShape,
  depends: { heard: heard.atScope.controller },
  run: async ({ heard }, { input }) => {
    const { text, calls } = replies[heard.get().length] ?? { text: "", calls: [] };
    heard.update((all) => [...all, input.messages]);
    input.say(text);
    return { kind: "reply" as const, calls };
  },
});

test("the model's next request holds the typed action; a bad call comes back as its finding", async () => {
  const { server, tab } = await boot({ brain });
  const seen = follow(tab, "t");
  await say(tab, "t", "Go");
  await until(() => seen.last?.kind === "call" && seen.last.id.includes(".2/"));
  await tap(tab, seen.last?.id, { action: "approve", params: { note: "Friday" } });
  await until(() => seen.over);

  const [, second, third] = server.resolve(heard);
  expect(second?.filter((m) => m.role === "tool").map((m) => m.end)).toEqual(
    Array.from({ length: 4 }, () => "failed"),
  );
  expect(third?.at(-1)).toMatchObject({
    role: "tool",
    end: "done",
    result: { action: "approve", params: { note: "Friday" } },
  });
});

const stubborn: Model = operation({
  label: "test.stubborn",
  input: askShape,
  run: async () => ({ kind: "reply" as const, calls: [{ name: "rocket.launch", input: {} }] }),
});

const broken: Model = operation({
  label: "test.broken",
  input: askShape,
  run: async (): Promise<Answer> => {
    throw new Error("no quota");
  },
});

test("a turn has a most number of steps, and a broken model ends the turn, not the server", async () => {
  for (const [brain, note] of [
    [stubborn, "It took 20 steps."],
    [broken, "Error: no quota"],
  ] as const) {
    const { tab } = await boot({ brain });
    const seen = follow(tab, "t");
    await say(tab, "t", "Go");
    await until(() => seen.over);
    expect(seen.view.turn).toMatchObject({ end: "failed", note });
  }
});

const tried = data({ label: "test.tried", initial: 0 });

/** A model that is full two times, the second time in the middle of a reply. */
const full: Model = operation({
  label: "test.full",
  input: askShape,
  depends: { tried: tried.atScope.controller },
  run: async ({ tried }, { input }): Promise<Answer> => {
    tried.update((n) => n + 1);
    if (tried.get() === 1) return { kind: "again", note: "Full.", after: 50 };

    input.say("Here ");
    if (tried.get() === 2) return { kind: "again", note: "Cut." };
    input.say("it is.");
    return { kind: "reply", calls: [] };
  },
});

test("a full model: the same step runs again after a wait, and leaves one reply", async () => {
  const { main, server, tab } = await boot({ brain: full });
  const seen = follow(tab, "t");
  await say(tab, "t", "Go");
  await until(() => seen.over);

  expect(seen.view.turn).toMatchObject({ end: "done", note: undefined });
  expect(seen.view.items).toMatchObject([{ kind: "user" }, { kind: "step", text: "Here it is." }]);
  const lines = await server.run(main.read, { input: { thread: "t", after: 0 } });
  const waits = lines.flatMap(({ at, body }) => (body.kind === "turn.wait" ? [body.at - at] : []));
  expect(waits).toHaveLength(2);
  expect(waits[0]).toBeGreaterThanOrEqual(60);
});

const chatty: Model = operation({
  label: "test.chatty",
  input: askShape,
  run: async (_, { input }) => {
    const count = Number(input.messages.findLast((m) => m.role === "user")?.text);
    for (let n = 0; n < count; n++) input.say(`w${String(n).padStart(4, "0")} `);
    return { kind: "reply" as const, calls: [] };
  },
});

test("2,000 pieces come in order, and the bytes grow with the text, not with its square", async () => {
  const sent: number[] = [];
  for (const count of [1000, 2000]) {
    const { tab, wire } = await boot({ brain: chatty });
    const seen = follow(tab, "t");
    await say(tab, "t", String(count));
    await until(() => seen.over);

    const words = Array.from({ length: count }, (_, n) => `w${String(n).padStart(4, "0")} `);
    expect(seen.last).toMatchObject({ text: words.join("") });
    sent.push(wire.bytes);
  }
  expect((sent[1] ?? 0) / (sent[0] ?? 1)).toBeLessThan(2.1);
});

test("a surface grows line by line; a bad line inside it does not stop the text", async () => {
  const { tab } = await boot();
  const fence = [
    "Look:",
    "```spec",
    '{"op":"add","path":"/root","value":"a"}',
    '{"op":"add","path":"/elements/a","value":{"type":"Text","props":{"text":"Hi"},"children":[]}}',
    "{not a patch",
    "```",
    "Done.",
  ];
  const read = (lines: number) =>
    tab.run(segments, { input: { text: fence.slice(0, lines).join("\n") } });

  expect(read(1)).toEqual([{ kind: "md", text: "Look:" }]);
  expect(read(3)).toMatchObject([{ kind: "md" }, { kind: "spec", n: 0, spec: { root: "a" } }]);
  expect(read(7)).toMatchObject([
    { kind: "md", text: "Look:\n" },
    { kind: "spec", n: 0, spec: { elements: { a: { props: { text: "Hi" } } } } },
    { kind: "md", text: "Done." },
  ]);
});

test("each action has its text form, for when no call waits", async () => {
  const { tab } = await boot();
  const form = (act: Act) => tab.run(actText, { input: act });

  expect(form(pro)).toBe("I chose: Pro");
  expect(form(yes)).toBe("Approved.");
  expect(form({ action: "approve", params: { note: "Go" } })).toBe("Approved: Go");
  expect(form({ action: "decline", params: {} })).toBe("Declined.");
  expect(form({ action: "decline", params: { note: "Later" } })).toBe("Declined: Later");
});
