import { operation } from "@tinkered/core";
import { z } from "zod/mini";

import { type Act, bodyShape, type Call, eventShape } from "./contract";

// The projection of a thread's log. The page folds each event as it comes; the server folds the
// whole log to learn where a turn stands. One fold, so both sides always agree.

export type Step = {
  readonly kind: "step";
  readonly id: string;
  readonly turn: string;
  readonly seq: number;
  readonly text: string;
  /** Unset while the model writes, and after a crash in the middle of it. */
  readonly calls?: readonly Call[];
};

export type Asked = {
  readonly kind: "call";
  readonly id: string;
  readonly turn: string;
  readonly name: string;
  readonly input: unknown;
  readonly end?: "done" | "failed" | "interrupted";
  readonly result?: unknown;
};

export type Said = {
  readonly kind: "user";
  readonly id: string;
  readonly seq: number;
  readonly text: string;
  readonly act?: { readonly block: string; readonly act: Act };
};

export type Turn = {
  readonly id: string;
  readonly agent: string;
  readonly end?: "done" | "failed" | "cut";
  readonly note?: string;
  /** It failed, and tries again at `at`. */
  readonly wait?: { readonly at: number; readonly tries: number; readonly of: number };
};

/** Words for later. */
export type Timer = { readonly id: string; readonly at: number; readonly text: string };

export type View = {
  readonly seq: number;
  readonly items: readonly (Said | Step | Asked)[];
  readonly turn?: Turn;
  /** The agent the last submission named. */
  readonly agent?: string;
  /** The consumer that took the thread last. */
  readonly holder?: string;
  /** The last submission that a turn took. */
  readonly through: number;
  readonly sessions: Readonly<Record<string, string>>;
  readonly timers: readonly Timer[];
};

export const emptyView: View = { seq: 0, items: [], through: 0, sessions: {}, timers: [] };

type Item = View["items"][number];

/** A turn that failed: its reason, its next time, and its next try. */
const foldWait = operation({
  label: "harness.foldWait",
  input: z.object({ turn: z.custom<Turn>(), body: bodyShape }),
  run: (_, { input: { turn, body } }): Turn => {
    if (body.kind === "turn.fault") return { ...turn, note: body.note };
    if (body.kind === "turn.wait") {
      const { at, tries, of } = body;
      return { ...turn, wait: { at, tries, of } };
    }
    if (body.kind !== "taken" || turn.end) return turn;
    return { ...turn, note: undefined, wait: undefined };
  },
});

/** Where the turn stands. */
const foldTurn = operation({
  label: "harness.foldTurn",
  input: z.object({ turn: z.optional(z.custom<Turn>()), body: bodyShape }),
  depends: { foldWait },
  run: ({ foldWait }, { input: { turn, body } }): Turn | undefined => {
    if (body.kind === "turn.open") return { id: body.turn, agent: body.agent };
    if (!turn) return undefined;
    if (body.kind !== "turn.close") return foldWait.run({ input: { turn, body } });

    return { ...turn, end: body.end, note: body.note, wait: undefined };
  },
});

/** Who works on the thread, and how far they came. */
const foldThread = operation({
  label: "harness.foldThread",
  input: z.object({ view: z.custom<View>(), body: bodyShape }),
  run: (_, { input: { view, body } }): Partial<View> => {
    if (body.kind === "user") return { agent: body.agent ?? view.agent };
    if (body.kind === "taken") return { holder: body.consumer };
    if (body.kind === "turn.close") return { through: body.through };
    if (body.kind !== "session") return {};
    return { sessions: { ...view.sessions, [body.agent]: body.session } };
  },
});

/** The words that wait for their time. */
const foldTimers = operation({
  label: "harness.foldTimers",
  input: z.object({ timers: z.custom<View["timers"]>(), body: bodyShape }),
  run: (_, { input: { timers, body } }): View["timers"] => {
    if (body.kind === "timer.set") {
      const { timer: id, at, text } = body;
      return [...timers, { id, at, text }];
    }
    if (body.kind !== "timer.off" && body.kind !== "user") return timers;
    return timers.filter(({ id }) => id !== body.timer);
  },
});

/** A line that changes an item: more text, or an end. */
const foldChange = operation({
  label: "harness.foldChange",
  input: z.object({ items: z.custom<View["items"]>(), body: bodyShape }),
  run: (_, { input: { items, body } }): readonly Item[] => {
    if (body.kind === "text") {
      return items.map((item) =>
        item.kind === "step" && item.id === body.step
          ? { ...item, text: item.text + body.text }
          : item,
      );
    }
    if (body.kind === "step.outcome") {
      const { step, calls } = body;
      return items.map((i) => (i.kind === "step" && i.id === step ? { ...i, calls } : i));
    }
    if (body.kind !== "call.outcome") return items;

    const { call, end, result } = body;
    return items.map((i) => (i.kind === "call" && i.id === call ? { ...i, end, result } : i));
  },
});

/** The part that a person reads: words, replies and calls. */
const foldItems = operation({
  label: "harness.foldItems",
  input: z.object({ items: z.custom<View["items"]>(), event: eventShape }),
  depends: { foldChange },
  run: ({ foldChange }, { input: { items, event } }): readonly Item[] => {
    const { body, seq } = event;
    if (body.kind === "user") {
      return [...items, { kind: "user", id: `u${seq}`, seq, text: body.text, act: body.act }];
    }
    // The same step or call again: a crash cut the first try, so its half answer goes.
    if (body.kind === "step.intent") {
      const { step: id, turn } = body;
      return [...items.filter((i) => i.id !== id), { kind: "step", id, turn, seq, text: "" }];
    }
    if (body.kind === "call.intent") {
      const { call: id, turn, name, input } = body;
      return [...items.filter((i) => i.id !== id), { kind: "call", id, turn, name, input }];
    }

    return foldChange.run({ input: { items, body } });
  },
});

/** Puts one event on the view. An event the view already has changes nothing. */
export const fold = operation({
  label: "harness.fold",
  input: z.object({ view: z.custom<View>(), event: eventShape }),
  depends: { foldThread, foldTurn, foldItems, foldTimers },
  run: ({ foldThread, foldTurn, foldItems, foldTimers }, { input: { view, event } }): View => {
    if (event.seq <= view.seq) return view;

    return {
      ...view,
      ...foldThread.run({ input: { view, body: event.body } }),
      turn: foldTurn.run({ input: { turn: view.turn, body: event.body } }),
      items: foldItems.run({ input: { items: view.items, event } }),
      timers: foldTimers.run({ input: { timers: view.timers, body: event.body } }),
      seq: event.seq,
    };
  },
});
