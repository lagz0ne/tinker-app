import {
  type Query,
  query,
  type SDKMessage,
  type SDKResultMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { serve } from "@tinkered/bun";
import { capsule, operation, tag } from "@tinkered/core";
import { z } from "zod/mini";

import { type Ended, turnShape } from "./agent.server";
import { record, type Writing } from "./claude-lines.server";
import { messageId, openStore } from "./claude-session.server";
import { askName } from "./contract";
import { journal } from "./journal.server";
import { openDoor, shutDoor } from "./mcp.server";
import type { Asked, View } from "./view";
import { worker } from "./worker.server";

// Claude Code as an agent, by its Agent SDK. It keeps its own loop, tools and session; we send it
// the person's words, write what it does on our log, and give it one tool of ours: the question.
// Our server has a copy of its session, so a consumer on another machine can go on with it.

/** The path of the program. With none, it is the one that comes with the SDK. */
const program = tag<string | undefined>({ label: "claude.program", default: undefined });
/** The folder it works in. */
const folder = tag<string>({ label: "claude.folder" });

/** The environment of the program: the cmd passes what it needs. */
const env = tag<Readonly<Record<string, string | undefined>>>({
  label: "claude.env",
  secret: true,
});

/** The server's model door. With one, the program gets the key of its lease, and no other. */
const gate = tag<string | undefined>({ label: "claude.gate", default: undefined });

/** The environment of the program for one thread. */
const envOf = operation({
  label: "claude.envOf",
  input: z.object({ thread: z.string() }),
  depends: { env, gate, modelKey: worker.modelKey },
  run: ({ env, gate, modelKey }, { input: { thread } }) => {
    if (gate === undefined) return { ...env };
    return {
      ...env,
      ANTHROPIC_BASE_URL: gate,
      ANTHROPIC_API_KEY: modelKey.run({ input: { thread } }),
      ANTHROPIC_AUTH_TOKEN: undefined,
      CLAUDE_CODE_OAUTH_TOKEN: undefined,
    };
  },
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
  readonly program: Query;
  /** The way in: the program reads each message when it can. */
  readonly words: WritableStreamDefaultWriter<SDKUserMessage>;
  readonly writing: Writing;
  /** The submissions that its session had before this run. */
  readonly had: ReadonlySet<number>;
  /** The last line of our log that `pass` read: each submission goes once. */
  seen: number;
  /** The last submission that went to the program. */
  through: number;
  /** How the last answer failed. `again`: it may work later. */
  failure?: { readonly note: string; readonly again: boolean };
  /** Whether the API was full or away in the last call. */
  away: boolean;
  /** When the account's limit ends, in ms. */
  resets: number;
};

/** The program's words for a fault that passes. It made the call again itself, for some minutes. */
const passing: readonly unknown[] = ["rate_limit", "overloaded", "server_error"];

type Store = Awaited<ReturnType<typeof openStore.run>>;

/** Starts the program. With `session`, it goes on with that one, from our server's copy. */
const spawn = operation({
  label: "claude.spawn",
  input: z.object({
    thread: z.string(),
    token: z.string(),
    session: z.optional(z.string()),
    store: z.custom<Store["store"]>(),
    words: z.custom<ReadableStream<SDKUserMessage>>(),
    until: z.instanceof(AbortSignal),
  }),
  depends: { program, envOf, folder, url: serve.url },
  run: (
    { program, envOf, folder, url },
    { input: { thread, token, session, store, words, until } },
  ) => {
    const abortController = new AbortController();
    until.addEventListener("abort", () => abortController.abort(), { once: true });
    if (until.aborted) abortController.abort();

    const tinker = {
      type: "http" as const,
      url: new URL(`/api/mcp/${token}`, url.get() ?? "").href,
    };
    return query({
      prompt: words,
      options: {
        pathToClaudeCodeExecutable: program,
        cwd: folder,
        env: envOf.run({ input: { thread } }),
        abortController,
        resume: session,
        sessionStore: store,
        // Each line leaves at once: what the server does not have is lost with this machine.
        sessionStoreFlush: "eager",
        systemPrompt: { type: "preset", preset: "claude_code" },
        includePartialMessages: true,
        strictMcpConfig: true,
        mcpServers: { tinker },
        allowedTools: [`mcp__tinker__${askName}`],
      },
    });
  },
});

const tell = operation({
  label: "claude.tell",
  input: z.object({
    running: z.custom<Running>(),
    id: z.custom<SDKUserMessage["uuid"]>(),
    text: z.string(),
  }),
  run: async (_, { input: { running, id, text } }) => {
    const content = [{ type: "text" as const, text }];
    const message = { role: "user" as const, content };
    await running.words.write({ type: "user", uuid: id, parent_tool_use_id: null, message });
  },
});

/** Sends the submissions that are new on the log. It answers how many. */
const pass = operation({
  label: "claude.pass",
  input: z.object({ running: z.custom<Running>() }),
  depends: { read: journal.read, messageId, tell },
  run: async ({ read, messageId, tell }, { input: { running } }) => {
    const { thread } = running;
    const lines = read.run({ input: { thread, after: running.seen } });
    running.seen = lines.at(-1)?.seq ?? running.seen;
    const said = lines.flatMap(({ seq, body }) =>
      body.kind === "user" ? [{ seq, text: body.text }] : [],
    );
    running.through = said.at(-1)?.seq ?? running.through;

    const fresh = said.filter(({ seq }) => !running.had.has(seq));
    for (const { seq, text } of fresh) {
      const id = messageId.run({ input: { thread, seq } });
      await tell.run({ input: { running, id, text } });
    }
    return fresh.length;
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

/** Keeps how an answer ended. */
const noteEnd = operation({
  label: "claude.noteEnd",
  input: z.object({ running: z.custom<Running>(), message: z.custom<SDKResultMessage>() }),
  run: (_, { input: { running, message } }) => {
    const note = message.subtype === "success" ? message.result : message.errors.join("; ");
    running.failure = message.is_error ? { note, again: running.away } : undefined;
  },
});

/** Keeps what a message says about the API's state and about the end of an answer. */
const noteState = operation({
  label: "claude.noteState",
  input: z.object({ running: z.custom<Running>(), message: z.custom<SDKMessage>() }),
  depends: { noteEnd },
  run: ({ noteEnd }, { input: { running, message } }) => {
    if (message.type === "assistant" && !message.parent_tool_use_id) {
      running.away = passing.includes(message.error);
    }
    if (message.type === "rate_limit_event") {
      const { status, resetsAt = 0 } = message.rate_limit_info;
      running.resets = status === "rejected" ? resetsAt * 1000 : 0;
    }

    if (message.type === "result") noteEnd.run({ input: { running, message } });
  },
});

/** Writes one message of the program on our log. It answers whether an answer ended. */
const hearOne = operation({
  label: "claude.hearOne",
  input: z.object({ running: z.custom<Running>(), message: z.custom<SDKMessage>() }),
  depends: { record, noteState, write: worker.write, say: worker.say },
  run: async ({ record, noteState, write, say }, { input: { running, message }, log }) => {
    const { thread, writing } = running;
    if (message.type === "system" && message.subtype === "mirror_error") {
      log.error("claude: lines of the session are lost", { thread, error: message.error });
    }
    for (const body of record.run({ input: { message, writing } })) {
      if (body.kind === "text") say.run({ input: { thread, line: body } });
      else await write.run({ input: { thread, line: body } });
    }
    noteState.run({ input: { running, message } });
    return message.type === "result";
  },
});

/** Hears the program until it ends. */
const hear = operation({
  label: "claude.hear",
  input: z.object({ running: z.custom<Running>(), over: z.instanceof(AbortController) }),
  depends: { hearOne, pass },
  run: async ({ hearOne, pass }, { input: { running, over } }) => {
    for await (const message of running.program) {
      if (!(await hearOne.run({ input: { running, message } }))) continue;

      // Its answer is whole. With no newer words for it, the turn is over.
      if (over.signal.aborted || (await pass.run({ input: { running } }))) continue;
      over.abort();
      await running.words.close();
    }
  },
});

/** Starts the program for a turn, or starts it again for a turn that a crash cut. */
const begin = operation({
  label: "claude.begin",
  input: z.object({ turn: turnShape, token: z.string() }),
  depends: { view: journal.view, openStore, messageId, settleCut, spawn, tell },
  run: async (deps, { input: { turn: asked, token } }) => {
    const { thread, turn, resumed, until } = asked;
    const { items, sessions, through } = deps.view.run({ input: { thread } });
    const known = sessions["claude-code"];
    const { store, found, ids } = await deps.openStore.run({ input: { thread, session: known } });
    const had = items.flatMap((i) =>
      i.kind === "user" &&
      i.seq > through &&
      ids.has(deps.messageId.run({ input: { thread, seq: i.seq } }))
        ? [i.seq]
        : [],
    );

    // Our words wait here until the program reads them.
    const words = new TransformStream<SDKUserMessage, SDKUserMessage>(undefined, undefined, {
      highWaterMark: Infinity,
    });
    // A session that died before its first line got to the server starts again.
    const session = found ? known : undefined;
    const program = deps.spawn.run({
      input: { thread, token, session, store, words: words.readable, until },
    });
    // A cut reply has no outcome: the next one takes its place.
    const whole = items.filter((i) => i.kind === "step" && i.turn === turn && i.calls);
    const running: Running = {
      thread,
      program,
      words: words.writable.getWriter(),
      writing: { turn, count: whole.length, open: false, calls: [] },
      had: new Set(had),
      seen: through,
      through,
      away: false,
      resets: 0,
    };
    if (!resumed) return running;

    await deps.settleCut.run({ input: { thread, items } });
    if (!had.length) return running;

    const text = "Your turn stopped before its end. Go on.";
    await deps.tell.run({ input: { running, id: undefined, text } });
    return running;
  },
});

const turn = operation({
  label: "claude.turn",
  input: turnShape,
  depends: { openDoor, shutDoor, begin, steer, hear },
  run: async (deps, { input, clock, defer }): Promise<Ended> => {
    const { thread, turn, until } = input;
    const token = deps.openDoor.run({ input: { thread, turn } });
    defer(() => deps.shutDoor.run({ input: { token } }));
    const running = await deps.begin.run({ input: { turn: input, token } });

    const over = new AbortController();
    const stop = AbortSignal.any([until, over.signal]);
    const steering = deps.steer.run({ input: { running, until: stop } });
    const heard = await deps.hear.settle({ input: { running, over } });
    over.abort();
    await steering;
    if (until.aborted || heard.status === "cancelled") return { kind: "stopped" };

    // A program that died with no answer may do better in its next start.
    const died = heard.status === "failed" && { note: String(heard.error), again: true };
    const { through, failure = died, resets } = running;
    if (!failure) return { kind: "done", through };

    const { note, again } = failure;
    if (!again) return { kind: "failed", through, note };
    return { kind: "again", note, after: Math.max(0, resets - clock.currentTimeMillis()) };
  },
});

export const claudeCode = capsule({
  label: "claude",
  config: { program, env: env.required, folder: folder.required, gate },
  exports: { turn },
});
