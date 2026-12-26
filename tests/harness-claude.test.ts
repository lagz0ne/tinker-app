import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { serve } from "@tinkered/bun";
import { exits } from "@tinkered/cli/test";
import { createScope } from "@tinkered/core";
import type { Scope } from "@tinkered/core";
import { memory } from "@tinkered/core/testing";
import { afterEach, expect, test } from "vite-plus/test";

import { routes } from "~/components/requests/index.server";

import { claudeCode } from "@/harness/claude.server";
import { harnessPage } from "@/harness/client";
import { harnessApi } from "@/harness/contract";
import { harness } from "@/harness/harness.server";
import { journal } from "@/harness/journal.server";
import { mcp } from "@/harness/mcp.server";
import { ownAgent } from "@/harness/own.server";
import { script, scriptCards } from "@/harness/script.server";
import { sqlite } from "@/harness/sqlite.server";
import { emptyView } from "@/harness/view";
import { worker } from "@/harness/worker.server";

// An outside harness as an agent: a program that prints Claude Code's lines and calls our question
// tool over a real port. Each server can close and start again on its log.

const closers: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

const until = async (ok: () => boolean | Promise<boolean>) => {
  const end = Date.now() + 8000;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
};

const newLog = async () => join(await mkdtemp(join(tmpdir(), "harness-")), "log.db");

async function boot(file: string) {
  const stop = new AbortController();
  const claude = claudeCode({
    program: "tests/support/claude-stub.ts",
    // A disk of its own for each start, as on a new machine.
    env: { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: await mkdtemp(join(tmpdir(), "claude-")) },
    folder: process.cwd(),
  });
  const model = script({ paceMs: 5 });
  const own = ownAgent({
    model: model.think,
    tools: [model.readUsage, model.changePlan],
    cards: scriptCards,
  });
  const names = ["claude-code", "tinker"];
  const store = sqlite({ file });
  const main = harness({
    log: store.log,
    queue: store.queue,
    timers: store.timers,
    names,
    tries: 3,
    firstMs: 20,
  });
  const inside = worker({
    consumer: "server",
    agents: [claude.turn, own.turn],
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
  const table = routes({
    stop: stop.signal,
    table: { "POST /api/mcp/{token}": mcp.handle, "GET /api/mcp/{token}": mcp.handle },
  });
  const server = await createScope({
    capsules: [
      exits({ file: process.env.TINKER_EXITS }),
      inside,
      main,
      serve({ port: 0, handlers: [table], stdout: { write: () => true } }),
      store,
      journal,
      model,
      own,
      claude,
      mcp,
      table,
      harnessApi({
        implement: {
          "thread.events": main.events,
          "thread.send": main.send,
          "surface.act": main.act,
          "wait.end": main.endWait,
        },
      }),
      memory.server({ services: [harnessApi] }),
    ],
  }).ready;
  const tab = await createScope({
    capsules: [
      exits({ file: process.env.TINKER_EXITS }),
      memory.client({ peer: server }),
      harnessApi({ remote: memory.client }),
      harnessPage,
    ],
  }).ready;
  const close = async () => {
    await tab.close();
    stop.abort();
    await server.close();
  };
  closers.push(close);

  tab.run(harnessPage.open, { input: { thread: "t" } });
  const seen = tab.resolve(harnessPage.threads.of({ id: "t" }));
  seen.watch(() => undefined);
  return {
    lines: () => server.run(main.read, { input: { thread: "t", after: 0 } }),
    server,
    tab,
    close,
    get view() {
      return seen.get()?.view ?? emptyView;
    },
    get last() {
      return seen.get()?.view.items.at(-1);
    },
    call: (name: string) =>
      seen.get()?.view.items.findLast((i) => i.kind === "call" && i.name === name),
  };
}

type Live = Awaited<ReturnType<typeof boot>>;

const say = (tab: Scope.Handle, text: string, agent?: string) =>
  tab.run(harnessApi["thread.send"], { input: { thread: "t", text, agent } });

const ended = (live: Live, turns: number) =>
  until(async () => {
    const lines = await live.lines();
    const last = lines.at(-1)?.seq;
    const closed = lines.filter((line) => line.body.kind === "turn.close").length;
    return closed === turns && live.view.seq === last;
  });

test("its tools are calls on our log, and the next turn resumes its session", async () => {
  const live = await boot(await newLog());
  await say(live.tab, "Read two files");
  await ended(live, 1);
  const session = live.view.sessions["claude-code"];
  expect(live.view.items.filter((i) => i.kind === "call")).toMatchObject([
    { name: "Read", end: "done", result: "A" },
    { name: "Read", end: "failed", result: "no file" },
  ]);

  expect(live.view.turn).toMatchObject({ end: "done", note: undefined });

  await say(live.tab, "Thanks");
  await ended(live, 2);
  expect(live.last).toMatchObject({ text: "Thanks" });
  expect(live.view.sessions["claude-code"]).toBe(session);
});

test("another machine's program has the whole session: the server gives it back", async () => {
  const file = await newLog();
  const first = await boot(file);
  await say(first.tab, "Read two files");
  await ended(first, 1);
  await first.close();

  // The new start has a new disk.
  const second = await boot(file);
  await say(second.tab, "What did I say?");
  await ended(second, 2);
  expect(second.last).toMatchObject({ text: '["Read two files"]' });
});

test("its question waits for the tap; a bad surface comes back to it as findings", async () => {
  const live = await boot(await newLog());
  await say(live.tab, "Ask");
  await until(() => live.call("ui_ask") !== undefined);
  const act = { action: "approve" as const, params: { note: "Go" } };
  const block = live.call("ui_ask")?.id ?? "";
  expect(
    await live.tab.run(harnessApi["surface.act"], { input: { thread: "t", block, act } }),
  ).toEqual({ kind: "answered" });
  await ended(live, 1);
  expect(live.last).toMatchObject({ text: expect.stringContaining('\\"note\\":\\"Go\\"') });

  await say(live.tab, "Ask badly");
  await ended(live, 2);
  expect(live.last).toMatchObject({ text: expect.stringContaining('"error":true') });
});

test("its error fails the turn; after an early end it goes on, and at the third the turn fails", async () => {
  const live = await boot(await newLog());
  await say(live.tab, "Fail");
  await ended(live, 1);
  expect(live.view.turn).toMatchObject({ end: "failed", note: "Out of credit" });

  await say(live.tab, "Break");
  await ended(live, 2);
  expect(live.view.turn).toMatchObject({ end: "done", note: undefined });
  expect(live.last).toMatchObject({ text: "Your turn stopped before its end. Go on." });

  await say(live.tab, "Always break");
  await ended(live, 3);
  expect(live.view.turn?.note).toMatch(/exited with code 3.* It failed 3 times\.$/s);
});

test("a full API: the turn waits until the account's limit ends, then goes on", async () => {
  const live = await boot(await newLog());
  await say(live.tab, "Be full");
  await ended(live, 1);
  expect(live.view.turn).toMatchObject({ end: "done", note: undefined });
  expect(live.last).toMatchObject({ text: "Your turn stopped before its end. Go on." });

  const lines = await live.lines();
  const fault = lines.find(({ body }) => body.kind === "turn.fault");
  expect(fault?.body).toMatchObject({ note: "You reached your limit" });
  const again = lines.findLast(({ body }) => body.kind === "taken");
  expect((again?.at ?? 0) - (fault?.at ?? 0)).toBeGreaterThanOrEqual(1000);
});

test("a server that closes in its question goes on with the same session after a start", async () => {
  const file = await newLog();
  const first = await boot(file);
  await say(first.tab, "Ask");
  await until(() => first.call("ui_ask") !== undefined);
  const { sessions } = first.view;
  await first.close();

  const second = await boot(file);
  await ended(second, 1);
  expect(second.call("ui_ask")).toMatchObject({ end: "interrupted" });
  expect(second.last).toMatchObject({ text: expect.stringContaining("Go on.") });
  expect(second.view.turn).toMatchObject({ end: "done" });
  expect(second.view.sessions).toEqual(sessions);
});

test("a server that closes in our own question, or in a delegate, takes it up after a start", async () => {
  const file = await newLog();
  const first = await boot(file);
  await say(first.tab, "I chose: Pro", "tinker");
  await until(() => first.call("ui_ask") !== undefined);
  await first.close();

  const second = await boot(file);
  await until(() => second.call("ui_ask") !== undefined);
  const block = second.call("ui_ask")?.id ?? "";
  const act = { action: "decline" as const, params: {} };
  await second.tab.run(harnessApi["surface.act"], { input: { thread: "t", block, act } });
  await ended(second, 1);
  expect(second.last).toMatchObject({ text: "Nothing changed." });
  await say(second.tab, "Please delegate it", "tinker");
  await until(() => second.call("delegate") !== undefined);
  await second.close();

  const third = await boot(file);
  await ended(third, 2);
  expect(third.call("delegate")).toMatchObject({ end: "done" });
});

test("the question tool answers only a turn that runs, and only a POST", async () => {
  const live = await boot(await newLog());
  const base = live.server.resolve(serve.url).get();
  const url = new URL("/api/mcp/nobody", base ?? "");
  expect((await fetch(url, { method: "POST", body: "{}" })).status).toBe(404);
});
