import { type Operation, tag } from "@tinkered/core";
import { z } from "zod/mini";

// What the harness asks of an agent. Our own loop and an outside harness fill the same slot.

export const turnShape = z.object({
  thread: z.string(),
  turn: z.string(),
  /** The turn was open when the last process died. */
  resumed: z.boolean(),
  /** Aborts when the server closes. The turn stays open on the log, for the next start. */
  until: z.instanceof(AbortSignal),
});

export type Ended =
  /** `through`: the last submission the agent took. */
  | { readonly kind: "done"; readonly through: number }
  | { readonly kind: "failed"; readonly through: number; readonly note: string }
  /** It may work later. `after`: the least wait in ms, when the agent knows it. */
  | { readonly kind: "again"; readonly note: string; readonly after?: number }
  | { readonly kind: "stopped" };

export type Agent = Operation.Handle<Promise<Ended>, z.infer<typeof turnShape>>;

/** The agents, in the order of `agentName`. */
export const agent = tag<Agent>({ label: "harness.agent" });
export const agentName = tag<string>({ label: "harness.agentName" });
