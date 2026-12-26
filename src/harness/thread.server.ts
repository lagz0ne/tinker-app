import { data, operation, tag } from "@tinkered/core";
import { z } from "zod/mini";

import { eventShape } from "./contract";
import { logSlot } from "./slots";
import { type Draft, emptyState, jobsOf, stateShape, sum } from "./state.server";
import { emptyView, fold } from "./view";
import type { Piece } from "./work";

// The server's one way to a thread: read it, or change it by a rule.

/** How long this server waits at most before it looks again by itself. Another server may have
 * written to the same log, or a backend may have lost a word. */
export const pollMs = tag<number>({ label: "harness.pollMs", default: 1000 });

/** What this process knows to be new. Each count only grows, so a look that came before the wait
 * misses nothing. */
const wakes = data({
  label: "harness.wakes",
  mode: "keyed",
  parse: z.object({ name: z.string(), count: z.number() }),
  key: (wake) => ({ name: wake.name }),
});

/** The names: a thread has a new line, a thread may be free, the outbox has a job. */
export const lineOf = operation({
  label: "harness.lineOf",
  input: z.object({ thread: z.string() }),
  run: (_, { input: { thread } }) => `line/${thread}`,
});

export const free = "free";
export const jobs = "jobs";

export const wake = operation({
  label: "harness.wake",
  input: z.object({ name: z.string() }),
  depends: { wakes: wakes.atScope.controller },
  run: ({ wakes }, { input: { name } }) => {
    wakes.set({ name, count: (wakes.of({ name }).get()?.count ?? 0) + 1 });
  },
});

/** The count now. Read it before the look, and give it to `idle` after that. */
export const count = operation({
  label: "harness.count",
  input: z.object({ name: z.string() }),
  depends: { wakes: wakes.atScope.controller },
  run: ({ wakes }, { input: { name } }) => wakes.of({ name }).get()?.count ?? 0,
});

/** Waits for a wake that came after `since`, for `ms`, or for `until`. */
export const idle = operation({
  label: "harness.idle",
  input: z.object({
    name: z.string(),
    since: z.number(),
    ms: z.number(),
    until: z.instanceof(AbortSignal),
  }),
  depends: { wakes: wakes.atScope.controller },
  run: async ({ wakes }, { input: { name, since, ms, until }, clock }) => {
    const seen = wakes.of({ name });
    const woken = new AbortController();
    const look = () => {
      if ((seen.get()?.count ?? 0) !== since) woken.abort();
    };
    const off = seen.watch(look);
    look();

    await clock.sleep(ms, AbortSignal.any([until, woken.signal])).catch(() => undefined);
    off();
  },
});

/** The lines of a thread after a place. */
export const read = operation({
  label: "harness.read",
  input: z.object({ thread: z.string(), after: z.number() }),
  depends: { log: logSlot.required },
  run: async ({ log }, { input }) => z.array(eventShape).parse(await log.read(input)),
});

/** Where the thread stands: its whole log, folded. */
export const view = operation({
  label: "harness.view",
  input: z.object({ thread: z.string() }),
  depends: { read, fold },
  run: async ({ read, fold }, { input: { thread } }) => {
    const lines = await read.run({ input: { thread, after: 0 } });
    return lines.reduce((view, event) => fold.run({ input: { view, event } }), emptyView);
  },
});

/** What the rules know about a thread now. A log from before has lines and no state: its lines
 * give it. */
export const load = operation({
  label: "harness.loadState",
  input: z.object({ thread: z.string() }),
  depends: { log: logSlot.required, read, sum },
  run: async ({ log, read, sum }, { input: { thread } }) => {
    const found = await log.load(thread);
    if (found) return { rev: found.rev, state: stateShape.parse(found.state), old: false };

    const lines = await read.run({ input: { thread, after: 0 } });
    const state = lines.reduce((state, event) => sum.run({ input: { state, event } }), emptyState);
    return { rev: 0, state, old: lines.length > 0 };
  },
});

export type Change = Draft & { readonly piece?: Piece & { readonly session: string } };

/** Says what comes next for a thread. Nothing: no change. It can run again on a newer state. */
export type Rule = (now: Draft) => Change | undefined;

/**
 * Changes a thread by a rule. The lines, the state and the outbox go to the log in one
 * transaction, and only on the state that the rule read (optimistic concurrency). Another writer
 * came first: read again, and ask the rule again.
 */
export const change = operation({
  label: "harness.change",
  input: z.object({ thread: z.string(), rule: z.custom<Rule>() }),
  depends: { log: logSlot.required, load, jobsOf, lineOf, wake },
  run: async ({ log, load, jobsOf, lineOf, wake }, { input: { thread, rule } }) => {
    for (;;) {
      const { rev, state: before, old } = await load.run({ input: { thread } });
      const next = rule({ thread, state: before, lines: [] });
      if (!next) return { wrote: false as const, state: before };

      const { state, lines, piece } = next;
      const { put, over } = jobsOf.run({
        input: { before: old ? emptyState : before, draft: next },
      });
      if (!(await log.commit({ thread, rev, state, lines, put, over, piece }))) continue;

      if (lines.length) wake.run({ input: { name: lineOf.run({ input: { thread } }) } });
      if (put.length) wake.run({ input: { name: jobs } });
      return { wrote: true as const, state, first: before.seq + 1 };
    }
  },
});
