import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ws } from "@tinkered/bun/client";
import { exits } from "@tinkered/cli/test";
import { createScope } from "@tinkered/core";
import { afterAll, afterEach, expect, test } from "vite-plus/test";

import { harnessPage } from "@/harness/client";
import { type Event, harnessApi } from "@/harness/contract";
import { emptyView, fold } from "@/harness/view";

import { listenAnthropic } from "./support/anthropic";

// The real server command as a process, killed with SIGKILL at the worst moments, then started
// again on the same log.

/** Takes the telemetry, so nothing leaves this machine. */
const collector = Bun.serve({ port: 0, fetch: () => new Response(null, { status: 204 }) });
afterAll(() => collector.stop(true));

const closers: Array<() => unknown> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

const until = async (ok: () => boolean) => {
  const end = Date.now() + 12_000;
  while (!ok()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
};

const freePort = async () => {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const { port } = probe;
  await probe.stop(true);
  return String(port);
};

/** The server process, and one tab that stays open while the server dies and comes back. */
async function boot(extra: Record<string, string> = {}) {
  const home = await mkdtemp(join(tmpdir(), "harness-"));
  const PORT = await freePort();
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    PORT,
    HARNESS_FILE: join(home, "log.db"),
    OTEL_SERVICE_NAME: "harness-test",
    VICTORIA_TRACES_URL: `${collector.url}traces`,
    VICTORIA_LOGS_URL: `${collector.url}logs`,
    ...extra,
  };

  const start = async () => {
    const server = Bun.spawn([process.execPath, "cmds/host.ts"], {
      env,
      stdout: "pipe",
      stderr: "inherit",
    });
    const listening = Promise.withResolvers<void>();
    void (async () => {
      for await (const text of server.stdout.pipeThrough(new TextDecoderStream())) {
        if (text.includes("listening on")) listening.resolve();
      }
      listening.reject(new Error("the server did not start"));
    })();

    await listening.promise;
    return async () => {
      server.kill("SIGKILL");
      await server.exited;
    };
  };

  let kill = await start();
  closers.push(() => kill());
  const tab = await createScope({
    capsules: [
      exits({ file: process.env.TINKER_EXITS }),
      ws.client({ url: `ws://localhost:${PORT}/rpc` }),
      harnessApi({ remote: ws.client }),
      harnessPage,
    ],
  }).ready;
  closers.push(() => tab.close());

  tab.run(harnessPage.open, { input: { thread: "t" } });
  const seen = tab.resolve(harnessPage.threads.of({ id: "t" }));
  seen.watch(() => undefined);
  return {
    tab,
    get view() {
      return seen.get()?.view ?? emptyView;
    },
    crash: async () => {
      await kill();
      await until(() => seen.get()?.lost === true);
      kill = await start();
      await until(() => seen.get()?.lost === false);
    },
    /** The whole log, read again from its first line. */
    log: async () => {
      const lines: Event[] = [];
      const input = { thread: "t", after: 0 };
      for await (const got of await tab.run(harnessApi["thread.events"], { input })) {
        if (got.kind === "current") break;
        lines.push(got.event);
      }
      return lines;
    },
  };
}

type Live = Awaited<ReturnType<typeof boot>>;

const say = (live: Live, text: string, agent?: string) =>
  live.tab.run(harnessApi["thread.send"], { input: { thread: "t", text, agent } });

const call = (live: Live, name: string) =>
  live.view.items.findLast((i) => i.kind === "call" && i.name === name);

const over = (live: Live) => live.view.turn?.end !== undefined;

/** How many lines of a kind the log has. The page's view must be the log's own fold. */
const count = async (live: Live, kind: string) => {
  const lines = await live.log();
  const whole = lines.reduce(
    (view, event) => live.tab.run(fold, { input: { view, event } }),
    emptyView,
  );
  expect(live.view).toEqual(whole);
  return lines.filter((line) => line.body.kind === kind).length;
};

/** The text of the reply that is there now, in pieces so far. */
const wrote = (live: Live) => {
  const last = live.view.items.at(-1);
  return last?.kind === "step" ? last.text.length : 0;
};

test("killed while the model writes: the step runs again, and the page misses no line", async () => {
  const live = await boot();
  await say(live, "Show me the plans");
  await until(() => wrote(live) > 30);
  await live.crash();
  await until(() => over(live));

  expect(await count(live, "turn.open")).toBe(1);
  expect(await count(live, "step.intent")).toBe(2);
  expect(live.view.items.filter((i) => i.kind === "step")).toHaveLength(1);
  expect(live.view.items.at(-1)).toMatchObject({ text: expect.stringMatching(/one month\.$/) });
}, 60_000);

test("killed in a safe tool: the tool runs again; the finished model call does not", async () => {
  const live = await boot();
  await say(live, "Read the usage");
  await until(() => call(live, "usage.read") !== undefined);
  await live.crash();
  await until(() => over(live));

  expect(call(live, "usage.read")).toMatchObject({ end: "done", result: { seats: 7, of: 10 } });
  expect(await count(live, "step.intent")).toBe(2);
  expect(await count(live, "call.intent")).toBe(1);
}, 60_000);

test("killed on an open question, then in an unsafe tool: the tap still answers, the tool is not run again", async () => {
  const live = await boot();
  await say(live, "I chose: Pro");
  await until(() => call(live, "ui_ask") !== undefined);
  await live.crash();
  const block = call(live, "ui_ask")?.id ?? "";
  const act = { action: "approve" as const, params: {} };
  const tap = { input: { thread: "t", block, act } };
  expect(await live.tab.run(harnessApi["surface.act"], tap)).toEqual({ kind: "answered" });
  await until(() => call(live, "plan.change") !== undefined);
  expect(call(live, "ui_ask")).toMatchObject({ end: "done", result: act });

  await live.crash();
  await until(() => over(live));
  expect(call(live, "plan.change")).toMatchObject({ end: "interrupted" });
  expect(live.view.items.at(-1)).toMatchObject({ text: expect.stringContaining("interrupted") });
  expect(await count(live, "turn.open")).toBe(1);
}, 60_000);

const claude = test.skipIf(!Bun.which("claude"));

/** The real Claude Code program on a scripted model. */
async function bootClaude() {
  const api = listenAnthropic();
  closers.push(api.stop);
  const live = await boot({ ANTHROPIC_BASE_URL: api.url, ANTHROPIC_API_KEY: "local-script" });
  return { api, live };
}

claude(
  "Claude Code asks: the tap is its tool's typed result, with no text turn",
  async () => {
    const { api, live } = await bootClaude();
    await say(live, "Deploy it", "claude-code");
    await until(() => call(live, "ui_ask") !== undefined);
    const block = call(live, "ui_ask")?.id ?? "";
    const act = { action: "approve" as const, params: { note: "Friday is fine" } };
    const tap = { input: { thread: "t", block, act } };
    expect(await live.tab.run(harnessApi["surface.act"], tap)).toEqual({ kind: "answered" });
    await until(() => over(live));

    expect(live.view.turn).toMatchObject({ agent: "claude-code", end: "done" });
    expect(await count(live, "user")).toBe(1);
    const last = JSON.stringify(api.requests.at(-1)?.messages.findLast((m) => m.role === "user"));
    expect(last).toContain("tool_result");
    expect(last).toContain("Friday is fine");
  },
  60_000,
);

claude(
  "killed in a Claude Code turn: the next start resumes its session",
  async () => {
    const { api, live } = await bootClaude();
    await say(live, "Count to two hundred", "claude-code");
    await until(() => wrote(live) > 30);
    await live.crash();
    await until(() => over(live));

    expect(live.view.turn).toMatchObject({ end: "done" });
    expect(live.view.items.filter((i) => i.kind === "step")).toHaveLength(1);
    expect(live.view.items.at(-1)).toMatchObject({ text: "I went on." });
    expect(await count(live, "turn.open")).toBe(1);
    expect(JSON.stringify(api.requests.at(-1)?.messages)).toContain("Count to two hundred");
  },
  60_000,
);

claude(
  "words for a busy Claude Code go to the same program, in the same turn",
  async () => {
    const { live } = await bootClaude();
    await say(live, "Count to two hundred", "claude-code");
    await until(() => wrote(live) > 30);
    await say(live, "One more thing");
    await until(() => over(live));

    expect(await count(live, "turn.open")).toBe(1);
    expect(live.view.items.at(-1)).toMatchObject({ text: "I also did the one more thing." });
  },
  60_000,
);
