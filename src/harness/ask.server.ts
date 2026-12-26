import { operation } from "@tinkered/core";
import { z } from "zod/mini";

import type { Call } from "./contract";
import { journal } from "./journal.server";
import { checkSpec } from "./surface";
import { worker } from "./worker.server";

export const askInput = z.object({ spec: z.unknown() });

/**
 * One question to the person, for our own loop and for an outside agent. The person's action comes
 * to the log as the call's outcome, typed. After a restart the log has the intent, so it only
 * waits again.
 */
export const ask = operation({
  label: "harness.ask",
  input: z.object({
    thread: z.string(),
    turn: z.string(),
    call: z.custom<Call>(),
    /** The log has the intent already. */
    open: z.boolean(),
    until: z.instanceof(AbortSignal),
  }),
  depends: { check: checkSpec, write: worker.write, outcome: journal.outcome },
  run: async ({ check, write, outcome }, { input: { thread, turn, call, open, until } }) => {
    if (!open) await write.run({ input: { thread, line: { kind: "call.intent", turn, ...call } } });

    const given = askInput.safeParse(call.input);
    const checked = check.run({ input: { spec: given.data?.spec } });
    if (checked.kind === "bad") {
      const result = checked.findings;
      await write.run({
        input: { thread, line: { kind: "call.outcome", call: call.call, end: "failed", result } },
      });
    }
    return outcome.run({ input: { thread, call: call.call, until } });
  },
});
