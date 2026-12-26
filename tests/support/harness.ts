import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ws } from "@tinkered/bun/client";
import { exits } from "@tinkered/cli/test";
import { createScope } from "@tinkered/core";
import { afterAll, afterEach, expect } from "vite-plus/test";

import { harnessPage } from "@/harness/client";
import { type Event, harnessApi } from "@/harness/contract";
import { emptyView, fold } from "@/harness/view";

import { listenAnthropic } from "./anthropic";

// The harness as real processes, for the tests that kill them: the server, the consumers outside
// it, and one tab that stays open.

/** Takes the telemetry, so nothing leaves this machine. */
const collector = Bun.serve({ port: 0, fetch: () => new Response(null, { status: 204 }) });
afterAll(() => collector.stop(true));

export const closers: Array<() => unknown> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

export const until = async (ok: () => boolean) => {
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

/** A program of `cmds/`, up when it prints its port. */
async function program(file: string, env: Record<string, string>) {
  const child = Bun.spawn([process.execPath, file], { env, stdout: "pipe", stderr: "inherit" });
  const listening = Promise.withResolvers<void>();
  void (async () => {
    for await (const text of child.stdout.pipeThrough(new TextDecoderStream())) {
      if (text.includes("listening on")) listening.resolve();
    }
    listening.reject(new Error(`${file} did not start`));
  })();

  await listening.promise;
  return child;
}

const stop = async (child: Bun.Subprocess) => {
  child.kill("SIGKILL");
  await child.exited;
};

/** The server process, and one tab that stays open while the server dies and comes back. */
export async function boot(extra: Record<string, string> = {}) {
  const home = await mkdtemp(join(tmpdir(), "harness-"));
  const PORT = await freePort();
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    PORT,
    HARNESS_FILE: join(home, "log.db"),
    // On Postgres and Redis, when the run has their addresses.
    HARNESS_POSTGRES: process.env.HARNESS_POSTGRES ?? "",
    HARNESS_REDIS: process.env.HARNESS_REDIS ?? "",
    HARNESS_SPACE: `test_${crypto.randomUUID()}`,
    OTEL_SERVICE_NAME: "harness-test",
    VICTORIA_TRACES_URL: `${collector.url}traces`,
    VICTORIA_LOGS_URL: `${collector.url}logs`,
    ...extra,
  };

  let server = await program("cmds/host.ts", env);
  closers.push(() => stop(server));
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
    /** Ends the server, and it does not come back. */
    kill: () => stop(server),
    crash: async () => {
      await stop(server);
      await until(() => seen.get()?.lost === true);
      server = await program("cmds/host.ts", env);
      await until(() => seen.get()?.lost === false);
    },
    /** The port of the server, for a consumer that the test starts itself. */
    port: PORT,
    /** Starts a consumer outside the server. It has a home of its own: what it wrote there is not
     * there for the next one. */
    consumer: async (name: string) => {
      const url = `ws://localhost:${PORT}/rpc`;
      const child = await program("cmds/consumer-host.ts", {
        ...env,
        // The model's key and address are the server's.
        ANTHROPIC_API_KEY: "",
        ANTHROPIC_BASE_URL: "",
        HOME: await mkdtemp(join(tmpdir(), "consumer-")),
        HARNESS_URL: url,
        HARNESS_NAME: name,
      });
      closers.push(() => stop(child));
      return child;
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

export type Live = Awaited<ReturnType<typeof boot>>;

export const say = (live: Live, text: string, agent?: string) =>
  live.tab.run(harnessApi["thread.send"], { input: { thread: "t", text, agent } });

export const call = (live: Live, name: string) =>
  live.view.items.findLast((i) => i.kind === "call" && i.name === name);

export const over = (live: Live) => live.view.turn?.end !== undefined;

/** How many lines of a kind the log has. The page's view must be the log's own fold. */
export const count = async (live: Live, kind: string) => {
  const lines = await live.log();
  const whole = lines.reduce(
    (view, event) => live.tab.run(fold, { input: { view, event } }),
    emptyView,
  );
  expect(live.view).toEqual(whole);
  return lines.filter((line) => line.body.kind === kind).length;
};

/** The text of the reply that is there now, in pieces so far. */
export const wrote = (live: Live) => {
  const last = live.view.items.at(-1);
  return last?.kind === "step" ? last.text.length : 0;
};

/** The real Claude Code program, the one that comes with the SDK, on a scripted model. */
export async function bootClaude(extra: Record<string, string> = {}) {
  const api = listenAnthropic();
  closers.push(api.stop);
  const live = await boot({
    ANTHROPIC_BASE_URL: api.url,
    ANTHROPIC_API_KEY: "local-script",
    ...extra,
  });
  return { api, live };
}
