import { http, serve, ws } from "@tinkered/bun";
import { createScope } from "@tinkered/core";

import { defineMain } from "~/base/main";
import { observeServerPanics } from "~/base/panics.server";
import { health } from "~/components/health";
import { routes } from "~/components/requests/index.server";
import { telemetry } from "~/components/telemetry/index.server";

import { greet } from "@/greet";
import { greetOps } from "@/greet/greet.server";
import { claudeCode } from "@/harness/claude.server";
import { harnessApi } from "@/harness/contract";
import { gate, gatePath } from "@/harness/gate.server";
import { harness } from "@/harness/harness.server";
import { journal } from "@/harness/journal.server";
import { mcp } from "@/harness/mcp.server";
import { ownAgent } from "@/harness/own.server";
import { postgres } from "@/harness/postgres.server";
import { redis } from "@/harness/redis.server";
import { script, scriptCards } from "@/harness/script.server";
import { sqlite } from "@/harness/sqlite.server";
import { workApi } from "@/harness/work";
import { worker } from "@/harness/worker.server";
import { issues } from "@/issues";
import { issueOps, membersOnly, demoSignIn } from "@/issues/ops.server";
import { todo } from "@/todo";
import { todoOps } from "@/todo/ops.server";

import { pageRows } from "./page.server";
import { pages, paths } from "./pages";

/** The env's defaults: the dev port, and the harness's file. With `HARNESS_HERE=no`
 * the server runs no agent itself: only consumers from outside do. `HARNESS_POSTGRES` puts the log
 * on Postgres, and `HARNESS_REDIS` puts the queue and the timers on Redis. `HARNESS_SPACE` is the
 * schema and the start of the keys there. Servers that share them need a `HARNESS_NAME` each. */
const defaults = {
  PORT: "4318",
  HARNESS_FILE: "harness.db",
  HARNESS_HERE: "yes",
  HARNESS_NAME: "server",
  HARNESS_POSTGRES: "",
  HARNESS_REDIS: "",
  HARNESS_SPACE: "harness",
  HARNESS_LEASE_MS: "15000",
  HARNESS_RETRY_MS: "10000",
  HARNESS_TRIES: "5",
};

/** The host starts the server; importing this command opens nothing. */
export default defineMain(async ({ env, args, cwd, signal, stdout, stderr, exit }) => {
  if (args.length) {
    stderr.write("Usage: bun cmds/host.ts\n");
    exit(64);
    return { closed: Promise.resolve() };
  }

  // Behind a TLS proxy the request URL is http: calls and tab batches must come from the public
  // origin. Empty (`PUBLIC_ORIGIN=` from a compose file or an env form) counts as unset.
  const origin = env.PUBLIC_ORIGIN || undefined;
  /** A built server sends telemetry from a worker thread; dev and tests keep it on this thread. */
  const sends = {
    service: env.OTEL_SERVICE_NAME,
    tracesUrl: env.VICTORIA_TRACES_URL === undefined ? undefined : new URL(env.VICTORIA_TRACES_URL),
    logsUrl: env.VICTORIA_LOGS_URL === undefined ? undefined : new URL(env.VICTORIA_LOGS_URL),
    console: stdout,
    level: env.LOG_LEVEL === undefined ? undefined : Number(env.LOG_LEVEL),
    history: env.SPAN_HISTORY === undefined ? undefined : Number(env.SPAN_HISTORY),
    origin,
  };
  const sink =
    env.NODE_ENV === "production"
      ? telemetry.thread({ ...sends, worker: new URL("./telemetry-worker.js", import.meta.url) })
      : telemetry.server(sends);

  // One rpc path, two wires (ADR 0215): HTTP owns the path and the routes, and the socket
  // attaches to it. A tab picks the wire per feature.
  const rpc = http.server({
    path: "/rpc",
    services: [greet.api, todo.board, todo.api, issues.board, issues.api, harnessApi, workApi],
    origin,
  });
  const socket = ws.server({ server: rpc });
  const settings = { ...defaults, ...env };
  // The harness: two agents on one log. The scripted model stands in for a real one.
  const model = script({});
  const own = ownAgent({
    model: model.think,
    tools: [model.readUsage, model.changePlan],
    cards: scriptCards,
  });
  const claude = claudeCode({ program: env.HARNESS_CLAUDE, env, folder: cwd });
  // The model's door for consumers from outside: the real key stays here.
  const door = gate({ key: env.ANTHROPIC_API_KEY, url: env.ANTHROPIC_BASE_URL });
  const names = ["tinker", "claude-code"];
  // Each slot has a backend of its own. With no address, a slot is in the SQLite file.
  const file = sqlite({ file: settings.HARNESS_FILE });
  const space = settings.HARNESS_SPACE;
  const far = postgres({ url: settings.HARNESS_POSTGRES, schema: space });
  const fast = redis({ url: settings.HARNESS_REDIS, prefix: `{${space}}` });
  const slots = () => {
    const { log } = settings.HARNESS_POSTGRES ? far : file;
    const { queue, timers } = settings.HARNESS_REDIS ? fast : file;
    return { log, queue, timers };
  };
  const main = harness({
    ...slots(),
    names,
    here: settings.HARNESS_NAME,
    workToken: env.HARNESS_TOKEN,
    leaseMs: Number(settings.HARNESS_LEASE_MS),
    firstMs: Number(settings.HARNESS_RETRY_MS),
    tries: Number(settings.HARNESS_TRIES),
  });
  const inside = worker({
    consumer: settings.HARNESS_NAME,
    agents: [own.turn, claude.turn],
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
    stop: signal,
    table: {
      "GET /api/health": health,
      "POST /api/telemetry": sink.route,
      // The question tool for an outside agent, one address a turn.
      "POST /api/mcp/{token}": mcp.handle,
      "GET /api/mcp/{token}": mcp.handle,
      [`POST ${gatePath}/v1/messages`]: door.messages,
      [`POST ${gatePath}/v1/messages/count_tokens`]: door.messages,
      ...pageRows,
    },
  });
  const app = createScope({
    signal,
    capsules: [
      // First, so its loop starts after the port is open: a turn that a crash cut goes on at
      // once, and Claude Code calls this server.
      ...[inside].filter(() => settings.HARNESS_HERE === "yes"),
      main,
      serve({
        port: Number(settings.PORT),
        pages,
        websocket: socket,
        handlers: [rpc, table],
        paths,
        development: env.NODE_ENV !== "production",
        stdout,
      }),
      sink,
      greet.api({ implement: greetOps }),
      // The todo feature: the server serves the list and is its only writer.
      todo.board({ serve: true }),
      todo.api({ implement: todoOps }),
      // The issue board: each part goes to its team's members; every call needs a viewer.
      issues.board({ serve: true, onStart: [demoSignIn, membersOnly] }),
      issues.api({ implement: issueOps, onStart: [demoSignIn] }),
      file,
      far,
      fast,
      journal,
      model,
      own,
      claude,
      mcp,
      door,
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
      rpc,
      socket,
      table,
    ],
  });

  const live = await app.ready;
  live.onClose(observeServerPanics(exit.bind(null, 1), app.closed, stderr));
  return app;
});
