import { rpc } from "@tinkered/core";
import { z } from "zod/mini";

// The harness's contract: both sides import it. One thread is one append-only log of events. The
// page is a projection of that log, and so is the state of a turn: a restart reads the log and
// goes on. Nothing else is stored.

/** What a person can do on a surface, typed. One union for a block in a reply and for a question. */
export const actShape = z.discriminatedUnion("action", [
  z.object({ action: z.literal("choose"), params: z.object({ value: z.string() }) }),
  z.object({ action: z.literal("approve"), params: z.object({ note: z.optional(z.string()) }) }),
  z.object({ action: z.literal("decline"), params: z.object({ note: z.optional(z.string()) }) }),
]);

export type Act = z.infer<typeof actShape>;

const callEnd = z.enum(["done", "failed", "interrupted"]);
const turnEnd = z.enum(["done", "failed", "cut"]);

const callShape = z.object({ call: z.string(), name: z.string(), input: z.unknown() });
export type Call = z.infer<typeof callShape>;

/** A submission: typed text, or an action no one waits for, with its text form. */
const userLine = z.object({
  kind: z.literal("user"),
  text: z.string(),
  agent: z.optional(z.string()),
  act: z.optional(z.object({ block: z.string(), act: actShape })),
  /** The timer that it waited on. */
  timer: z.optional(z.string()),
});

/** A consumer holds the thread from here on, under a lease with this number. */
const takenLine = z.object({
  kind: z.literal("taken"),
  consumer: z.string(),
  lease: z.number(),
});

/** What the server writes about time. `at` is a "not before", on the server's clock. */
const waitLines = [
  /** The turn stays open and no one holds it. `tries` of `of` are used. */
  z.object({
    kind: z.literal("turn.wait"),
    turn: z.string(),
    at: z.number(),
    tries: z.number(),
    of: z.number(),
  }),
  /** Words for later. When the time comes, they are a submission that names the timer. */
  z.object({
    kind: z.literal("timer.set"),
    timer: z.string(),
    at: z.number(),
    text: z.string(),
    agent: z.optional(z.string()),
  }),
  z.object({ kind: z.literal("timer.off"), timer: z.string() }),
] as const;

/** What a consumer writes while it holds a thread. */
const workLines = [
  z.object({ kind: z.literal("turn.open"), turn: z.string(), agent: z.string() }),
  /** `through`: the last submission the turn took. A later one starts the next turn. */
  z.object({
    kind: z.literal("turn.close"),
    turn: z.string(),
    end: turnEnd,
    through: z.number(),
    note: z.optional(z.string()),
  }),
  /** The turn failed, and may work later: a full model, a program that died. The server decides
   * when, and how often. `after`: the least wait in ms, when the agent knows it. */
  z.object({
    kind: z.literal("turn.fault"),
    turn: z.string(),
    note: z.string(),
    after: z.optional(z.number()),
  }),
  z.object({ kind: z.literal("step.intent"), turn: z.string(), step: z.string() }),
  z.object({ kind: z.literal("text"), step: z.string(), text: z.string() }),
  z.object({ kind: z.literal("step.outcome"), step: z.string(), calls: z.array(callShape) }),
  z.object({ kind: z.literal("call.intent"), turn: z.string(), ...callShape.shape }),
  z.object({
    kind: z.literal("call.outcome"),
    call: z.string(),
    end: callEnd,
    result: z.unknown(),
  }),
  /** The session of an outside agent: the next turn resumes it. */
  z.object({ kind: z.literal("session"), agent: z.string(), session: z.string() }),
] as const;

export const workShape = z.discriminatedUnion("kind", workLines);

export type Work = z.infer<typeof workShape>;

/**
 * One line of the log. An intent goes in before the work, its outcome after it (a write-ahead
 * log). So after a crash, an intent with no outcome names the work that was cut.
 */
export const bodyShape = z.discriminatedUnion("kind", [
  userLine,
  takenLine,
  ...waitLines,
  ...workLines,
]);

export type Body = z.infer<typeof bodyShape>;

export const eventShape = z.object({
  thread: z.string(),
  seq: z.number(),
  at: z.number(),
  body: bodyShape,
});

export type Event = z.infer<typeof eventShape>;

/** The question tool: its input is a surface, and the person's action is its result. */
export const askName = "ui_ask";

/** Every call of the page. `thread.events` is the way out; `thread.send` and `surface.act` are
 * the way in. */
export const harnessApi = rpc({
  "thread.events": {
    mode: "stream",
    /** `after`: the last `seq` the page has. A page that lost its link asks from there. */
    input: z.object({ thread: z.string(), after: z.number() }),
    output: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("line"), event: eventShape }),
      /** The page has every line there is. So a page whose link came back knows it, also when the
       * thread is quiet (Electric's `up-to-date` message). */
      z.object({ kind: z.literal("current") }),
    ]),
  },
  "thread.send": {
    input: z.object({
      thread: z.string(),
      text: z.string().check(z.trim(), z.minLength(1)),
      agent: z.optional(z.string()),
      /** Sends the words after this time, in ms. */
      after: z.optional(z.number().check(z.positive())),
    }),
    output: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("sent"), seq: z.number() }),
      z.object({ kind: z.literal("no-agent"), agents: z.array(z.string()) }),
    ]),
  },
  "surface.act": {
    input: z.object({ thread: z.string(), block: z.string(), act: actShape }),
    output: z.discriminatedUnion("kind", [
      /** A call waited for it: the typed action is the call's result. */
      z.object({ kind: z.literal("answered") }),
      /** No one waited: its text form is a submission. */
      z.object({ kind: z.literal("sent") }),
      /** The block was used before: from another tab, or by a double click. */
      z.object({ kind: z.literal("used") }),
      z.object({ kind: z.literal("gone") }),
    ]),
  },
  /** Ends a wait before its time: of a turn that failed, or of words for later. `drop` stops the
   * turn, or takes the words back. */
  "wait.end": {
    input: z.object({ thread: z.string(), id: z.string(), how: z.enum(["now", "drop"]) }),
    output: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("done") }),
      /** Nothing waits under this id: it goes on already, or it ended. */
      z.object({ kind: z.literal("gone") }),
    ]),
  },
});
