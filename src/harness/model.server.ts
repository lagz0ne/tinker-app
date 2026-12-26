import { type Operation, tag } from "@tinkered/core";
import { z } from "zod/mini";

import type { Call } from "./contract";

// The two things a loop of ours needs from outside: a model, and tools.

export type Message =
  | { readonly role: "user"; readonly text: string }
  | { readonly role: "assistant"; readonly text: string; readonly calls: readonly Call[] }
  | {
      readonly role: "tool";
      readonly call: string;
      readonly end: string;
      readonly result: unknown;
    };

/** How a model sees a tool. */
export type Card = {
  readonly name: string;
  readonly about: string;
  readonly input: z.core.$ZodType;
  /** It may run twice. After a crash the harness runs only such a tool again (pi-durable's rule). */
  readonly safe: boolean;
};

export const askShape = z.object({
  messages: z.custom<readonly Message[]>(),
  cards: z.custom<readonly Card[]>(),
  /** Takes each piece of text as it comes. */
  say: z.custom<(text: string) => void>(),
  until: z.instanceof(AbortSignal),
});

export type Answer =
  | {
      readonly kind: "reply";
      readonly calls: readonly { readonly name: string; readonly input: unknown }[];
    }
  /** The model is full or away. The same call may work later. */
  | { readonly kind: "again"; readonly note: string; readonly after?: number };

export type Model = Operation.Handle<Promise<Answer>, z.infer<typeof askShape>>;

export const model = tag<Model>({ label: "own.model" });

/** The tools, in the order of `toolCard`. A tool parses its own input. */
export const tool = tag<Operation.Handle<unknown, unknown>>({ label: "own.tool" });
export const toolCard = tag<Card>({ label: "own.toolCard" });
