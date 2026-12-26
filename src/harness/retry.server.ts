import { operation, tag } from "@tinkered/core";
import { z } from "zod/mini";

import { harnessApi } from "./contract";
import { journal } from "./journal.server";

// What waits for its time: a turn that failed and may work later, and words that a person sends
// for later. Both are a line on the log with a "not before" time, so a restart loses none. No loop
// looks at the clock: a consumer that asks for work gets it when the time has come.

/** How many times one turn may fail before the server ends it (SQS's receive count). */
export const tries = tag<number>({ label: "retry.tries", default: 5 });
/** The wait after the first failure. Each next one is two times as long. The numbers are those of
 * Kubernetes for a container that fails. */
export const firstMs = tag<number>({ label: "retry.firstMs", default: 10_000 });
export const mostMs = tag<number>({ label: "retry.mostMs", default: 300_000 });
/** A try that ran this long was a good one: the count starts again. */
export const calmMs = tag<number>({ label: "retry.calmMs", default: 600_000 });

const triedRow = z.object({ tries: z.number(), since: z.number(), until: z.number() });

/** Decides what comes after a failure of an open turn. */
export const decide = operation({
  label: "retry.decide",
  input: z.object({
    thread: z.string(),
    turn: z.string(),
    /** The last line that the turn can have read: later words start the next turn. */
    through: z.number(),
    note: z.string(),
    /** The least wait that the agent asked for. */
    after: z.optional(z.number()),
    /** The consumer went away. Its lease had to end first, so there was a wait already. */
    lost: z.boolean(),
  }),
  depends: { tries, firstMs, mostMs, calmMs, store: journal.store, append: journal.append },
  run: (deps, { input: { thread, turn, through, note, after = 0, lost }, clock, random }) => {
    const { tries: of, firstMs, mostMs, calmMs, store, append } = deps;
    const now = clock.currentTimeMillis();
    const last = triedRow.parse(store.tried.get({ $thread: thread }));
    const ran = (lost ? last.until : now) - last.since;
    const tries = ran < calmMs ? last.tries + 1 : 1;
    if (tries >= of) {
      const why = `${note} It failed ${tries} times.`;
      const body = { kind: "turn.close" as const, turn, end: "failed" as const, through };
      append.run({ input: { thread, body: { ...body, note: why } } });
      return { kind: "over" as const };
    }

    store.count.run({ $thread: thread, $tries: tries });
    if (lost) return { kind: "now" as const };

    // Half of the wait is by chance, so threads that failed together do not come back together.
    const most = Math.min(mostMs, firstMs * 2 ** (tries - 1));
    const at = Math.ceil(now + after + (most * (1 + random.next())) / 2);
    append.run({ input: { thread, body: { kind: "turn.wait", turn, at, tries, of } } });
    return { kind: "waits" as const };
  },
});

const timerRow = z.object({
  thread: z.string(),
  timer: z.string(),
  text: z.string(),
  agent: z.nullable(z.string()),
});

/** Sends the words of one timer. */
const fire = operation({
  label: "retry.fire",
  input: timerRow,
  depends: { submit: journal.submit },
  run: ({ submit }, { input: { thread, timer, text, agent } }) => {
    const body = { kind: "user" as const, text, timer, agent: agent ?? undefined };
    submit.run({ input: { thread, body } });
  },
});

/** Sends the words whose time has come. */
export const fireDue = operation({
  label: "retry.fireDue",
  depends: { store: journal.store, fire },
  run: ({ store, fire }, { clock }) => {
    for (const row of store.dueTimers.all({ $now: clock.currentTimeMillis() })) {
      fire.run({ input: timerRow.parse(row) });
    }
  },
});

const waitingRow = z.nullable(z.object({ tries: z.number(), of: z.number(), through: z.number() }));

/** Ends a wait before its time: does the thing now, or not at all. */
export const endWait = operation({
  label: "retry.endWait",
  input: harnessApi["wait.end"].input,
  depends: {
    store: journal.store,
    append: journal.append,
    stir: journal.stir,
    fire,
  },
  run: ({ store, append, stir, fire }, { input: { thread, id, how }, clock }) =>
    store.atomic(() => {
      const timer = z.nullable(timerRow).parse(store.timer.get({ $thread: thread, $timer: id }));
      if (timer) {
        if (how === "now") fire.run({ input: timer });
        else append.run({ input: { thread, body: { kind: "timer.off", timer: id } } });
        return { kind: "done" as const };
      }

      const waiting = waitingRow.parse(store.waiting.get({ $thread: thread, $turn: id }));
      if (!waiting) return { kind: "gone" as const };

      const { tries, of, through } = waiting;
      if (how === "now") {
        const at = clock.currentTimeMillis();
        append.run({ input: { thread, body: { kind: "turn.wait", turn: id, at, tries, of } } });
      } else {
        // Words that came after the failure are not of this turn: they start the next one.
        const body = { kind: "turn.close" as const, turn: id, end: "cut" as const, through };
        append.run({ input: { thread, body: { ...body, note: "The person stopped it." } } });
      }
      stir.run();
      return { kind: "done" as const };
    }),
});
