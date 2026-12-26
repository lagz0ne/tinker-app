import { type Resource, tag } from "@tinkered/core";

import type { Event } from "./contract";
import type { Piece } from "./work";

// The three places that the harness keeps things in. The cmd fills each one, and they need not be
// the same database. The rules are in the harness: a backend only keeps rows.
//
// The log is the truth. The queue and the timers only say "look at this thread now", so either can
// lose a word or say it twice. What they must be told goes into the log's own transaction (a
// transactional outbox), and a relay sends it on from there, at least once.

/** What the log wants from the queue or from the timers. */
export type Job =
  | { readonly kind: "queue"; readonly thread: string; readonly agent: string }
  /** One `id` never gets another time, so an old message that comes late changes nothing. */
  | { readonly kind: "timer"; readonly thread: string; readonly id: string; readonly at: number };

/** A job in the outbox. `rev` goes up when the same key is put again. */
export type Post = { readonly key: string; readonly rev: number; readonly job: Job };

export type Commit = {
  readonly thread: string;
  /** The `rev` that `load` gave; 0 for a thread that the log does not have. */
  readonly rev: number;
  /** What the rules know about the thread. The backend does not read it. */
  readonly state: unknown;
  readonly lines: readonly Event[];
  /** Jobs to send. They stay after that, so `again` can send them once more. */
  readonly put: readonly { readonly key: string; readonly job: Job }[];
  /** The keys of jobs that no one needs any more. */
  readonly over: readonly string[];
  /** A piece of an agent's session. It takes the place of each piece from its `at` on. */
  readonly piece?: Piece & { readonly session: string };
};

/** The lines of each thread, its state, and the outbox: all that must change together. */
export type Log = {
  readonly load: (thread: string) => Promise<{ rev: number; state: unknown } | undefined>;
  /** One transaction. False: another writer came first, and nothing is written. */
  readonly commit: (change: Commit) => Promise<boolean>;
  readonly read: (at: { thread: string; after: number }) => Promise<readonly unknown[]>;
  /** The next pieces of a session after a place, in order. */
  readonly pieces: (at: {
    readonly thread: string;
    readonly session: string;
    readonly after: { readonly part: string; readonly at: number };
    readonly most: number;
  }) => Promise<readonly Piece[]>;
  /** Jobs that are not sent. */
  readonly outbox: (most: number) => Promise<readonly Post[]>;
  /** These are sent. One that was put again since then is not. */
  readonly sent: (posts: readonly Post[]) => Promise<void>;
  /** Each job is not sent: the queue or the timers may have lost it. */
  readonly again: () => Promise<void>;
};

export type Taken =
  | {
      readonly kind: "item";
      readonly thread: string;
      /** Names this hold. The next one has another. */
      readonly receipt: string;
      /** How many ms ago the last hold ran out, if its holder did not end it. */
      readonly lapsed?: number;
    }
  /** `next`: in how many ms a hold can run out. */
  | { readonly kind: "none"; readonly next?: number };

/**
 * Threads with work. A thread is in it once. While someone holds it no one else gets it, and a push
 * in that time makes it free again after the hold (the work queue of Kubernetes). A hold runs out
 * unless its holder keeps it (the visibility timeout of SQS).
 */
export type Queue = {
  readonly push: (item: { thread: string; agent: string }) => Promise<void>;
  /** The oldest free thread for one of these agents. */
  readonly take: (by: {
    readonly holder: string;
    readonly agents: readonly string[];
    readonly ms: number;
  }) => Promise<Taken>;
  /** Holds it for `ms` from now. False: the hold is not there any more. */
  readonly keep: (hold: { thread: string; receipt: string; ms: number }) => Promise<boolean>;
  /** Whether the hold is there and has time left. */
  readonly held: (hold: { thread: string; receipt: string }) => Promise<boolean>;
  /** Ends the hold. `again`: the thread still has work. */
  readonly done: (hold: { thread: string; receipt: string; again: boolean }) => Promise<void>;
  /** Each hold of this holder runs out now. */
  readonly release: (holder: string) => Promise<void>;
};

export type Alarm = { readonly thread: string; readonly id: string };

/** Things to do at a time. */
export type Timers = {
  readonly set: (alarm: Alarm & { readonly at: number }) => Promise<void>;
  /** The alarms whose time has come. They stay until `drop`. `next`: in how many ms one more is. */
  readonly due: (most: number) => Promise<{ due: readonly Alarm[]; next?: number }>;
  readonly drop: (alarm: Alarm) => Promise<void>;
};

export const logSlot = tag<Resource.Handle<Log>>({ label: "harness.log" });
export const queueSlot = tag<Resource.Handle<Queue>>({ label: "harness.queue" });
export const timersSlot = tag<Resource.Handle<Timers>>({ label: "harness.timers" });
