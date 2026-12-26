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
};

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
};

export const emptyView: View = { seq: 0, items: [], through: 0, sessions: {} };

type Item = View["items"][number];

/** The part of the view that says where the turn stands. */
const foldTurn = operation({
  label: "harness.foldTurn",
  input: z.object({ view: z.custom<View>(), event: eventShape }),
  run: (_, { input: { view, event } }): Partial<View> => {
    const { body } = event;
    if (body.kind === "user") return { agent: body.agent ?? view.agent };
    if (body.kind === "taken") return { holder: body.consumer };
    if (body.kind === "turn.open") return { turn: { id: body.turn, agent: body.agent } };
    if (body.kind === "session") {
      return { sessions: { ...view.sessions, [body.agent]: body.session } };
    }
    if (body.kind !== "turn.close") return {};

    const { end, note, through } = body;
    return { through, turn: view.turn && { ...view.turn, end, note } };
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
  depends: { foldTurn, foldItems },
  run: ({ foldTurn, foldItems }, { input: { view, event } }): View => {
    if (event.seq <= view.seq) return view;

    return {
      ...view,
      ...foldTurn.run({ input: { view, event } }),
      items: foldItems.run({ input: { items: view.items, event } }),
      seq: event.seq,
    };
  },
});
