import { serve } from "@tinkered/bun";
import { capsule, operation, tag } from "@tinkered/core";
import { z } from "zod/mini";

import { type Ended, turnShape } from "./agent.server";
import { readLine, record, type Writing } from "./claude-lines.server";
import { askName } from "./contract";
import { journal } from "./journal.server";
import { openDoor, shutDoor } from "./mcp.server";
import type { Asked, View } from "./view";
import { worker } from "./worker.server";

// Claude Code as an agent. It keeps its own loop, tools and session; we send it the person's
// words, write what it does on our log, and give it one tool of ours: the question.

/** The program and its first arguments. */
const command = tag<readonly string[]>({ label: "claude.command", default: ["claude"] });
/** The folder it works in. */
const folder = tag<string>({ label: "claude.folder" });

/** The environment of the program: the cmd passes what it needs. */
const env = tag<Readonly<Record<string, string | undefined>>>({
  label: "claude.env",
  secret: true,
});

/** After a crash: the open calls ended with the program that made them. */
const settleCut = operation({
  label: "claude.settleCut",
  input: z.object({ thread: z.string(), items: z.custom<View["items"]>() }),
  depends: { write: worker.write },
  run: async ({ write }, { input: { thread, items } }) => {
    const open = items.filter((i): i is Asked => i.kind === "call" && !i.end);
    for (const { id: call } of open) {
      await write.run({
        input: {
          thread,
          line: { kind: "call.outcome", call, end: "interrupted", result: "The server stopped." },
        },
      });
    }
  },
});

/** What one turn holds while the program runs. */
type Running = {
  readonly thread: string;
  readonly program: Bun.Subprocess<"pipe", "pipe", "pipe">;
  readonly writing: Writing;
  /** The last line of our log that `pass` read: each submission goes once. */
  seen: number;
  /** The last submission that went to the program. */
  through: number;
};

/** Starts the program. A turn that is not the first resumes the program's own session. */
const spawn = operation({
  label: "claude.spawn",
  input: z.object({
    token: z.string(),
    session: z.optional(z.string()),
    until: z.instanceof(AbortSignal),
  }),
  depends: { command, env, folder, url: serve.url },
  run: ({ command, env, folder, url }, { input: { token, session, until } }) => {
    const tinker = { type: "http", url: new URL(`/api/mcp/${token}`, url.get() ?? "").href };
    const args = [
      "--print",
      "--verbose",
      "--include-partial-messages",
      "--input-format=stream-json",
      "--output-format=stream-json",
      "--strict-mcp-config",
      `--mcp-config=${JSON.stringify({ mcpServers: { tinker } })}`,
      `--allowedTools=mcp__tinker__${askName}`,
      ...(session ? [`--resume=${session}`] : []),
    ];
    return Bun.spawn([...command, ...args], {
      cwd: folder,
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      signal: until,
    });
  },
});

const tell = operation({
  label: "claude.tell",
  input: z.object({ running: z.custom<Running>(), text: z.string() }),
  run: async (_, { input: { running, text } }) => {
    const message = { role: "user", content: [{ type: "text", text }] };
    await running.program.stdin.write(`${JSON.stringify({ type: "user", message })}\n`);
    await running.program.stdin.flush();
  },
});

/** Sends the submissions that are new on the log. It answers how many. */
const pass = operation({
  label: "claude.pass",
  input: z.object({ running: z.custom<Running>() }),
  depends: { read: journal.read, tell },
  run: async ({ read, tell }, { input: { running } }) => {
    const lines = read.run({ input: { thread: running.thread, after: running.seen } });
    running.seen = lines.at(-1)?.seq ?? running.seen;
    const said = lines.flatMap(({ seq, body }) =>
      body.kind === "user" ? [{ seq, text: body.text }] : [],
    );
    running.through = said.at(-1)?.seq ?? running.through;

    for (const { text } of said) await tell.run({ input: { running, text } });
    return said.length;
  },
});

/** Sends each later submission to the busy program: it steers the turn. */
const steer = operation({
  label: "claude.steer",
  input: z.object({ running: z.custom<Running>(), until: z.instanceof(AbortSignal) }),
  depends: { pass, grown: journal.grown },
  run: async ({ pass, grown }, { input: { running, until } }) => {
    while (!until.aborted) {
      await pass.run({ input: { running } });
      const { thread, seen: after } = running;
      await grown.run({ input: { thread, after, until } });
    }
  },
});

/** Writes one line of the program on our log. */
const hearLine = operation({
  label: "claude.hearLine",
  input: z.object({ running: z.custom<Running>(), text: z.string() }),
  depends: { readLine, record, write: worker.write, say: worker.say },
  run: async ({ readLine, record, write, say }, { input: { running, text } }) => {
    const { thread, writing } = running;
    const line = readLine.run({ input: { text } });
    if (!line) return { kind: "more" as const };

    for (const body of record.run({ input: { line, writing } })) {
      if (body.kind === "text") say.run({ input: { thread, line: body } });
      else await write.run({ input: { thread, line: body } });
    }
    if (line.type !== "result") return { kind: "more" as const };

    const failure = line.is_error ? (line.result ?? "It ended with an error.") : undefined;
    return { kind: "answered" as const, failure };
  },
});

/** Hears the program until it ends. It answers the program's error. */
const hear = operation({
  label: "claude.hear",
  input: z.object({ running: z.custom<Running>(), over: z.instanceof(AbortController) }),
  depends: { hearLine, pass },
  run: async ({ hearLine, pass }, { input: { running, over } }) => {
    const { program } = running;
    let failure: string | undefined;
    let rest = "";
    for await (const piece of program.stdout.pipeThrough(new TextDecoderStream())) {
      const texts = (rest + piece).split("\n");
      rest = texts.pop() ?? "";
      for (const text of texts) {
        const heard = await hearLine.run({ input: { running, text } });
        if (heard.kind === "more") continue;

        failure = heard.failure;
        // Its answer is whole. With no newer words for it, the turn is over.
        if (await pass.run({ input: { running } })) continue;
        over.abort();
        await program.stdin.end();
      }
    }
    return failure;
  },
});

/** Starts the program for a turn, or starts it again for a turn that a crash cut. */
const begin = operation({
  label: "claude.begin",
  input: z.object({ turn: turnShape, token: z.string() }),
  depends: { view: journal.view, settleCut, spawn, tell },
  run: async ({ view, settleCut, spawn, tell }, { input: { turn: asked, token } }) => {
    const { thread, turn, resumed, until } = asked;
    const { items, sessions, seq, through } = view.run({ input: { thread } });
    const session = sessions["claude-code"];
    const program = spawn.run({ input: { token, session, until } });
    // A cut reply has no outcome: the next one takes its place.
    const whole = items.filter((i) => i.kind === "step" && i.turn === turn && i.calls);
    const writing = { turn, count: whole.length, calls: [] };
    const running: Running = { thread, program, writing, seen: through, through };
    if (!resumed) return running;

    await settleCut.run({ input: { thread, items } });
    if (!session) return running;

    // Its session has the words from before the crash.
    running.seen = seq;
    running.through = items.findLast((i) => i.kind === "user")?.seq ?? through;
    const text = "The server that runs you stopped in the middle of your turn. Go on.";
    await tell.run({ input: { running, text } });
    return running;
  },
});

const turn = operation({
  label: "claude.turn",
  input: turnShape,
  depends: { openDoor, shutDoor, begin, steer, hear },
  run: async (deps, { input, defer }): Promise<Ended> => {
    const { thread, turn, until } = input;
    const token = deps.openDoor.run({ input: { thread, turn } });
    defer(() => deps.shutDoor.run({ input: { token } }));
    const running = await deps.begin.run({ input: { turn: input, token } });
    const errors = new Response(running.program.stderr).text();

    const over = new AbortController();
    const stop = AbortSignal.any([until, over.signal]);
    const steering = deps.steer.run({ input: { running, until: stop } });
    const failure = await deps.hear.run({ input: { running, over } });
    over.abort();
    await steering;

    const code = await running.program.exited;
    if (until.aborted) return { kind: "stopped" };

    const { through } = running;
    if (failure === undefined && code === 0) return { kind: "done", through };
    return { kind: "failed", through, note: failure ?? `It ended with ${code}: ${await errors}` };
  },
});

export const claudeCode = capsule({
  label: "claude",
  config: { command, env: env.required, folder: folder.required },
  exports: { turn },
});
