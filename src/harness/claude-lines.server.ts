import { operation } from "@tinkered/core";
import { z } from "zod/mini";

import { type Body, askName, type Call } from "./contract";

// What Claude Code prints (`--output-format stream-json`), as lines of our log.

const block = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text") }),
  z.object({ type: z.literal("tool_use"), id: z.string(), name: z.string(), input: z.unknown() }),
  z.object({
    type: z.literal("tool_result"),
    tool_use_id: z.string(),
    content: z.unknown(),
    is_error: z.optional(z.boolean()),
  }),
]);

const pieceShape = z.object({
  type: z.string(),
  delta: z.optional(z.object({ text: z.optional(z.string()) })),
});

/** The lines of `--output-format stream-json` that we read. The rest are left. */
const line = z.discriminatedUnion("type", [
  z.object({ type: z.literal("system"), subtype: z.string(), session_id: z.optional(z.string()) }),
  z.object({
    type: z.literal("stream_event"),
    event: pieceShape,
  }),
  z.object({
    type: z.enum(["assistant", "user"]),
    message: z.object({ content: z.array(z.unknown()) }),
  }),
  z.object({ type: z.literal("result"), is_error: z.boolean(), result: z.optional(z.string()) }),
]);

export type Line = z.infer<typeof line>;

/** The reply that the program writes now. */
export type Writing = {
  readonly turn: string;
  /** The replies so far. The reply's id is the turn's with this number. */
  count: number;
  calls: Call[];
};

export const readLine = operation({
  label: "claude.readLine",
  input: z.object({ text: z.string() }),
  run: (_, { input }): Line | undefined => {
    try {
      return line.safeParse(JSON.parse(input.text)).data;
    } catch {
      return undefined;
    }
  },
});

/** A piece of the reply. */
const fromPiece = operation({
  label: "claude.fromPiece",
  input: z.object({ event: pieceShape, writing: z.custom<Writing>() }),
  run: (_, { input: { event, writing } }): readonly Body[] => {
    if (event.type === "message_start") {
      writing.count += 1;
      writing.calls = [];
    }
    const step = `${writing.turn}.${writing.count}`;
    if (event.type === "message_start") return [{ kind: "step.intent", turn: writing.turn, step }];
    if (event.type === "message_stop") {
      return [{ kind: "step.outcome", step, calls: writing.calls }];
    }
    return event.delta?.text ? [{ kind: "text", step, text: event.delta.text }] : [];
  },
});

/** A block of a whole message: a call that the program made, or what the call gave. */
const fromBlock = operation({
  label: "claude.fromBlock",
  input: z.object({ raw: z.unknown(), writing: z.custom<Writing>() }),
  run: (_, { input: { raw, writing } }): readonly Body[] => {
    const part = block.safeParse(raw).data;
    if (part?.type === "tool_result") {
      const end = part.is_error ? "failed" : "done";
      return [{ kind: "call.outcome", call: part.tool_use_id, end, result: part.content }];
    }
    // Our own tool writes its call itself, with the person's answer.
    if (part?.type !== "tool_use" || part.name.endsWith(askName)) return [];

    const call = { call: part.id, name: part.name, input: part.input };
    writing.calls.push(call);
    return [{ kind: "call.intent", turn: writing.turn, ...call }];
  },
});

/** One line of the program, as lines of our log. */
export const record = operation({
  label: "claude.record",
  input: z.object({ line: z.custom<Line>(), writing: z.custom<Writing>() }),
  depends: { fromPiece, fromBlock },
  run: ({ fromPiece, fromBlock }, { input: { line, writing } }): readonly Body[] => {
    switch (line.type) {
      case "system":
        return line.subtype === "init" && line.session_id
          ? [{ kind: "session", agent: "claude-code", session: line.session_id }]
          : [];
      case "stream_event":
        return fromPiece.run({ input: { event: line.event, writing } });
      case "assistant":
      case "user":
        return line.message.content.flatMap((raw) => fromBlock.run({ input: { raw, writing } }));
      case "result":
        return [];
    }
  },
});
