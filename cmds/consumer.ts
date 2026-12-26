import { serve } from "@tinkered/bun";
import { ws } from "@tinkered/bun/client";
import { createScope } from "@tinkered/core";

import { defineMain } from "~/base/main";
import { routes } from "~/components/requests/index.server";

import { claudeCode } from "@/harness/claude.server";
import { harnessApi } from "@/harness/contract";
import { gatePath } from "@/harness/gate.server";
import { hide } from "@/harness/hide.server";
import { journal } from "@/harness/journal.server";
import { mcp } from "@/harness/mcp.server";
import { mirror } from "@/harness/mirror.server";
import { ownAgent } from "@/harness/own.server";
import { script, scriptCards } from "@/harness/script.server";
import { workApi } from "@/harness/work";
import { worker } from "@/harness/worker.server";

/** The env's defaults: the dev server, and this consumer's name. */
const defaults = {
  HARNESS_URL: "ws://localhost:4318/rpc",
  HARNESS_NAME: "outside",
};

/**
 * A consumer: it takes threads from the harness server and runs their turns. It has no database.
 * It needs the server's address and the token: `HARNESS_TOKEN=… bun cmds/consumer-host.ts`. The
 * model's key stays on the server.
 */
export default defineMain(async ({ env, args, cwd, signal, stdout, stderr, exit }) => {
  if (args.length || !env.HARNESS_TOKEN) {
    stderr.write("Usage: HARNESS_TOKEN=<token> bun cmds/consumer-host.ts\n");
    exit(64);
    return { closed: Promise.resolve() };
  }

  const settings = { ...defaults, ...env };
  const model = script({});
  const own = ownAgent({
    model: model.think,
    tools: [model.readUsage, model.changePlan],
    cards: scriptCards,
  });
  // The model's door is next to the server's rpc path, on http.
  const server = new URL(settings.HARNESS_URL.replace(/^ws/, "http"));
  // The agent sees the environment without this consumer's own part. The person who starts the
  // consumer chooses the rest.
  const rest = Object.entries(env).filter(([name]) => !name.startsWith("HARNESS_"));
  const claude = claudeCode({
    program: env.HARNESS_CLAUDE,
    env: Object.fromEntries(rest),
    folder: cwd,
    gate: new URL(`.${gatePath}`, server).href,
  });
  const link = mirror({ token: env.HARNESS_TOKEN });
  // The question tool for an outside agent: this process gives it, on this machine only.
  const table = routes({
    stop: signal,
    table: { "POST /api/mcp/{token}": mcp.handle, "GET /api/mcp/{token}": mcp.handle },
  });

  const app = createScope({
    signal,
    capsules: [
      worker({
        consumer: settings.HARNESS_NAME,
        agents: [own.turn, claude.turn],
        names: ["tinker", "claude-code"],
        take: workApi["work.take"],
        beat: workApi["work.beat"],
        tell: workApi["work.tell"],
        hand: workApi["work.hand"],
        save: workApi["work.save"],
        load: workApi["work.load"],
        leave: workApi["work.leave"],
        follow: link.follow,
      }),
      serve({ port: 0, hostname: "127.0.0.1", handlers: [table], stdout }),
      ws.client({ url: settings.HARNESS_URL, meta: link.meta }),
      harnessApi({ remote: ws.client }),
      workApi({ remote: ws.client }),
      link,
      hide({ platform: process.platform }),
      // The copy of the threads it works on. It ends with the process.
      journal({ file: ":memory:" }),
      model,
      own,
      claude,
      mcp,
      table,
    ],
  });

  await app.ready;
  return app;
});
