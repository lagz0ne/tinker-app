import { operation, tag } from "@tinkered/core";
import { z } from "zod/mini";

import { type Body, harnessApi } from "./contract";
import { add, type Draft } from "./state.server";
import { change } from "./thread.server";

// What waits for its time: a turn that failed and may work later, and words that a person sends
// for later. Both are a line on the log with a "not before" time, so a restart loses none.

/** How many times one turn may fail before the server ends it (SQS's receive count). */
export const tries = tag<number>({ label: "retry.tries", default: 5 });
/** The wait after the first failure. Each next one is two times as long. The numbers are those of
 * Kubernetes for a container that fails. */
export const firstMs = tag<number>({ label: "retry.firstMs", default: 10_000 });
export const mostMs = tag<number>({ label: "retry.mostMs", default: 300_000 });
/** A try that ran this long was a good one: the count starts again. */
export const calmMs = tag<number>({ label: "retry.calmMs", default: 600_000 });

/** Decides what comes after a failure of an open turn. The failure is the draft's last line. */
export const decide = operation({
  label: "retry.decide",
  input: z.object({
    draft: z.custom<Draft>(),
    turn: z.string(),
    /** The last line that the turn can have read: later words start the next turn. */
    through: z.number(),
    note: z.string(),
    /** How long this try ran. */
    ran: z.number(),
    /** The least wait that the agent asked for. */
    after: z.optional(z.number()),
    /** The consumer went away. Its hold had to run out first, so there was a wait already. */
    lost: z.boolean(),
  }),
  depends: { tries, firstMs, mostMs, calmMs, add },
  run: (deps, { input, clock, random }): Draft => {
    const { tries: of, firstMs, mostMs, calmMs, add } = deps;
    const { draft, turn, through, note, ran, after = 0, lost } = input;
    const tries = ran < calmMs ? draft.state.tries + 1 : 1;
    if (tries >= of) {
      const why = `${note} It failed ${tries} times.`;
      const body: Body = { kind: "turn.close", turn, end: "failed", through, note: why };
      return add.run({ input: { draft, bodies: [body] } });
    }
    if (lost) return { ...draft, state: { ...draft.state, tries } };

    // Half of the wait is by chance, so threads that failed together do not come back together.
    const most = Math.min(mostMs, firstMs * 2 ** (tries - 1));
    const at = Math.ceil(clock.currentTimeMillis() + after + (most * (1 + random.next())) / 2);
    return add.run({ input: { draft, bodies: [{ kind: "turn.wait", turn, at, tries, of }] } });
  },
});

/** Ends a timer before its time. */
const endTimer = operation({
  label: "retry.endTimer",
  input: z.object({ draft: z.custom<Draft>(), id: z.string(), how: z.enum(["now", "drop"]) }),
  depends: { add },
  run: ({ add }, { input: { draft, id, how } }): Draft | undefined => {
    const timer = draft.state.timers.find((timer) => timer.id === id);
    if (!timer) return undefined;
    const { text, agent } = timer;
    const body: Body =
      how === "now" ? { kind: "user", text, agent, timer: id } : { kind: "timer.off", timer: id };
    return add.run({ input: { draft, bodies: [body] } });
  },
});

/** Ends the wait of a turn that failed. */
const endTry = operation({
  label: "retry.endTry",
  input: z.object({ draft: z.custom<Draft>(), id: z.string(), how: z.enum(["now", "drop"]) }),
  depends: { add },
  run: ({ add }, { input: { draft, id: turn, how }, clock }): Draft | undefined => {
    const { wait, turn: open, fault: through } = draft.state;
    if (!wait || open?.id !== turn) return undefined;
    if (how === "drop") {
      // Words that came after the failure are not of this turn: they start the next one.
      const note = "The person stopped it.";
      const body: Body = { kind: "turn.close", turn, end: "cut", through, note };
      return add.run({ input: { draft, bodies: [body] } });
    }

    const { tries, of } = wait;
    const at = clock.currentTimeMillis();
    const next = add.run({
      input: { draft, bodies: [{ kind: "turn.wait", turn, at, tries, of }] },
    });
    return { ...next, state: { ...next.state, wait: undefined } };
  },
});

/** Ends a wait before its time: does the thing now, or not at all. */
export const endWait = operation({
  label: "retry.endWait",
  input: harnessApi["wait.end"].input,
  depends: { change, endTimer, endTry },
  run: async ({ change, endTimer, endTry }, { input: { thread, id, how } }) => {
    const { wrote } = await change.run({
      input: {
        thread,
        rule: (draft) =>
          endTimer.run({ input: { draft, id, how } }) ?? endTry.run({ input: { draft, id, how } }),
      },
    });
    return wrote ? { kind: "done" as const } : { kind: "gone" as const };
  },
});
