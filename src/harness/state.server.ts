import { operation, tag } from "@tinkered/core";
import { z } from "zod/mini";

import { askName, type Body, type Event, eventShape } from "./contract";
import type { Job } from "./slots";

// What the rules know about a thread: a short sum of its log. It changes with the log in one
// transaction, so a rule reads this and not the whole log. No I/O here.

/** The agents that a person can name. A consumer says itself which of them it has. */
export const known = tag<string>({ label: "harness.known" });

export const stateShape = z.object({
  /** The last line. */
  seq: z.number(),
  /** The agent that the last submission named. */
  agent: z.optional(z.string()),
  /** The line of the last submission, and of the last one that a turn took. */
  said: z.number(),
  through: z.number(),
  /** The open turn. */
  turn: z.optional(z.object({ id: z.string(), agent: z.string() })),
  /** The open turn failed: no one gets the thread until this alarm. */
  wait: z.optional(z.object({ id: z.string(), at: z.number(), tries: z.number(), of: z.number() })),
  /** The line of the last failure. */
  fault: z.number(),
  tries: z.number(),
  /** Words for later. */
  timers: z.array(
    z.object({ id: z.string(), at: z.number(), text: z.string(), agent: z.optional(z.string()) }),
  ),
  /** Questions that wait for the person, and blocks that the person used. */
  asks: z.array(z.string()),
  used: z.array(z.string()),
  /** The number of the last hold. It only grows, so an old holder is known by its number. */
  lease: z.number(),
  consumer: z.optional(z.string()),
  /** When the hold began, and its line. */
  since: z.number(),
  took: z.number(),
  /** The holder gave the thread back, or said that the turn failed. */
  left: z.boolean(),
  /** The hold in the queue, and the hash of its key for the model's door. */
  receipt: z.string(),
  hash: z.string(),
  /** The last tell of this hold, and the line that it ended with. */
  told: z.number(),
  toldSeq: z.number(),
});

export type State = z.infer<typeof stateShape>;

export const emptyState: State = {
  seq: 0,
  said: 0,
  through: 0,
  fault: 0,
  tries: 0,
  timers: [],
  asks: [],
  used: [],
  lease: 0,
  since: 0,
  took: 0,
  left: true,
  receipt: "",
  hash: "",
  told: 0,
  toldSeq: 0,
};

const lineInput = z.object({ state: z.custom<State>(), event: eventShape });

/** What a line says about words: they wait for a turn, or for their time. */
const sumWords = operation({
  label: "state.sumWords",
  input: lineInput,
  run: (_, { input: { state, event } }): State => {
    const { body, seq } = event;
    const without = (id?: string) => state.timers.filter((timer) => timer.id !== id);
    if (body.kind === "user") {
      const used = body.act ? [...state.used, body.act.block] : state.used;
      const agent = body.agent ?? state.agent;
      return { ...state, said: seq, agent, used, timers: without(body.timer) };
    }
    if (body.kind === "timer.off") return { ...state, timers: without(body.timer) };
    if (body.kind !== "timer.set") return state;

    const { timer: id, at, text, agent } = body;
    return { ...state, timers: [...state.timers, { id, at, text, agent }] };
  },
});

/** What a line says about the turn: it runs, waits, or ended. */
const sumTurn = operation({
  label: "state.sumTurn",
  input: lineInput,
  run: (_, { input: { state, event } }): State => {
    const { body, seq, thread } = event;
    if (body.kind === "turn.open") return { ...state, turn: { id: body.turn, agent: body.agent } };
    if (body.kind === "turn.fault") return { ...state, fault: seq };
    if (body.kind === "turn.wait") {
      const { at, tries, of } = body;
      // The line names the alarm, so a later wait of this turn is another one.
      return { ...state, wait: { id: `${thread}@${seq}`, at, tries, of }, tries, left: true };
    }
    if (body.kind !== "turn.close") return state;

    return { ...state, turn: undefined, wait: undefined, tries: 0, through: body.through };
  },
});

/** What a line says about the holder, and about its questions. */
const sumHold = operation({
  label: "state.sumHold",
  input: lineInput,
  run: (_, { input: { state, event } }): State => {
    const { body, seq, at } = event;
    if (body.kind === "taken") {
      const { consumer, lease } = body;
      const hold = { consumer, lease, since: at, took: seq, left: false, told: 0, toldSeq: 0 };
      return { ...state, ...hold, wait: undefined };
    }
    if (body.kind === "call.intent" && body.name === askName) {
      return { ...state, asks: [...state.asks.filter((id) => id !== body.call), body.call] };
    }
    if (body.kind !== "call.outcome") return state;

    return { ...state, asks: state.asks.filter((id) => id !== body.call) };
  },
});

/** Puts one line on the sum. */
export const sum = operation({
  label: "state.sum",
  input: lineInput,
  depends: { sumWords, sumTurn, sumHold },
  run: ({ sumWords, sumTurn, sumHold }, { input: { state, event } }): State => {
    const words = sumWords.run({ input: { state: { ...state, seq: event.seq }, event } });
    const turn = sumTurn.run({ input: { state: words, event } });
    return sumHold.run({ input: { state: turn, event } });
  },
});

/** A change that is not written yet: the new lines, and the state after them. */
export type Draft = {
  readonly thread: string;
  readonly state: State;
  readonly lines: readonly Event[];
};

/** Adds lines to a draft. */
export const add = operation({
  label: "state.add",
  input: z.object({ draft: z.custom<Draft>(), bodies: z.custom<readonly Body[]>() }),
  depends: { sum },
  run: ({ sum }, { input: { draft, bodies }, clock }): Draft => {
    const at = clock.currentTimeMillis();
    return bodies.reduce(({ thread, state, lines }, body) => {
      const event = { thread, seq: state.seq + 1, at, body };
      return { thread, state: sum.run({ input: { state, event } }), lines: [...lines, event] };
    }, draft);
  },
});

/** The agent that the thread waits for. Nothing: it has no work now. A turn that waits for its
 * next try has none either: its alarm ends the wait, not the clock of who asks. */
export const work = operation({
  label: "state.work",
  input: z.object({ state: z.custom<State>() }),
  depends: { names: known.all },
  run: ({ names }, { input: { state } }) => {
    const { turn, wait, said, through, agent } = state;
    if (wait || (!turn && said <= through)) return undefined;
    return turn?.agent ?? agent ?? names[0] ?? "";
  },
});

/** All that the thread wants from the queue and the timers. */
const wants = operation({
  label: "state.wants",
  input: z.object({ thread: z.string(), state: z.custom<State>() }),
  depends: { work },
  run: ({ work }, { input: { thread, state } }) => {
    const alarms = state.wait ? [...state.timers, state.wait] : state.timers;
    const jobs = alarms.map(({ id, at }): Job => ({ kind: "timer", thread, id, at }));
    const agent = work.run({ input: { state } });
    if (agent !== undefined) jobs.push({ kind: "queue", thread, agent });
    return new Map(
      jobs.map((job) => [job.kind === "queue" ? `queue/${thread}` : `timer/${job.id}`, job]),
    );
  },
});

/** The outbox's part of a change. New words are always sent: a holder that ends its work now may
 * not have seen them. */
export const jobsOf = operation({
  label: "state.jobsOf",
  input: z.object({ before: z.custom<State>(), draft: z.custom<Draft>() }),
  depends: { wants },
  run: ({ wants }, { input: { before, draft } }) => {
    const { thread, state } = draft;
    const had = wants.run({ input: { thread, state: before } });
    const has = wants.run({ input: { thread, state } });
    const put = [...has].flatMap(([key, job]) => {
      const old = had.get(key);
      const other = old?.kind === "queue" && job.kind === "queue" && old.agent !== job.agent;
      const words = job.kind === "queue" && state.said !== before.said;
      return !old || other || words ? [{ key, job }] : [];
    });
    return { put, over: [...had.keys()].filter((key) => !has.has(key)) };
  },
});
