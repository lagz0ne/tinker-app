import type { SDKMessage, SDKPartialAssistantMessage } from "@anthropic-ai/claude-agent-sdk";
import { operation } from "@tinkered/core";
import { z } from "zod/mini";

import { askName, type Call, type Work } from "./contract";

// What Claude Code says, as lines of our log.

/** The blocks that we read. The rest are left. */
const block = z.discriminatedUnion("type", [
  z.object({ type: z.literal("tool_use"), id: z.string(), name: z.string(), input: z.unknown() }),
  z.object({
    type: z.literal("tool_result"),
    tool_use_id: z.string(),
    content: z.unknown(),
    is_error: z.optional(z.boolean()),
  }),
]);

/** The most of a call's input or result that the log shows, in characters of JSON. */
const shownSize = 100_000;

/** The reply that the program writes now. */
export type Writing = {
  readonly turn: string;
  /** The replies so far. The reply's id is the turn's with this number. */
  count: number;
  /** A reply began and has no end yet. */
  open: boolean;
  calls: Call[];
};

/** A piece of the reply. */
const fromPiece = operation({
  label: "claude.fromPiece",
  input: z.object({
    event: z.custom<SDKPartialAssistantMessage["event"]>(),
    writing: z.custom<Writing>(),
  }),
  run: (_, { input: { event, writing } }): readonly Work[] => {
    if (event.type === "message_start") {
      // The call to the model broke, and the program made it again: the same reply starts again.
      if (!writing.open) writing.count += 1;
      writing.open = true;
      writing.calls = [];
    }

    const step = `${writing.turn}.${writing.count}`;
    if (event.type === "message_start") return [{ kind: "step.intent", turn: writing.turn, step }];
    if (event.type === "message_stop") {
      writing.open = false;
      return [{ kind: "step.outcome", step, calls: writing.calls }];
    }

    if (event.type !== "content_block_delta" || event.delta.type !== "text_delta") return [];
    return [{ kind: "text", step, text: event.delta.text }];
  },
});

/** What the log shows of a call. The program has the whole of it in its session. */
const shown = operation({
  label: "claude.shown",
  input: z.object({ what: z.unknown() }),
  run: (_, { input: { what = null } }): unknown => {
    const size = JSON.stringify(what).length;
    return size > shownSize ? `${size} characters: too large to show.` : what;
  },
});

/** A block of a whole message: a call that the program made, or what the call gave. */
const fromBlock = operation({
  label: "claude.fromBlock",
  input: z.object({ raw: z.unknown(), writing: z.custom<Writing>() }),
  depends: { shown },
  run: ({ shown }, { input: { raw, writing } }): readonly Work[] => {
    const part = block.safeParse(raw).data;
    if (part?.type === "tool_result") {
      const end = part.is_error ? "failed" : "done";
      const result = shown.run({ input: { what: part.content } });
      return [{ kind: "call.outcome", call: part.tool_use_id, end, result }];
    }

    // Our own tool writes its call itself, with the person's answer.
    if (part?.type !== "tool_use" || part.name.endsWith(askName)) return [];

    const { id: call, name } = part;
    // The input is in the call's own line; the reply names the call.
    writing.calls.push({ call, name, input: null });
    const input = shown.run({ input: { what: part.input } });
    return [{ kind: "call.intent", turn: writing.turn, call, name, input }];
  },
});

/** One message of the program, as lines of our log. */
export const record = operation({
  label: "claude.record",
  input: z.object({ message: z.custom<SDKMessage>(), writing: z.custom<Writing>() }),
  depends: { fromPiece, fromBlock },
  run: ({ fromPiece, fromBlock }, { input: { message, writing } }): readonly Work[] => {
    if (message.type === "system" && message.subtype === "init") {
      return [{ kind: "session", agent: "claude-code", session: message.session_id }];
    }
    if (message.type === "stream_event") {
      return fromPiece.run({ input: { event: message.event, writing } });
    }
    if (message.type !== "assistant" && message.type !== "user") return [];

    const { content } = message.message;
    if (typeof content === "string") return [];
    return content.flatMap((raw) => fromBlock.run({ input: { raw, writing } }));
  },
});
