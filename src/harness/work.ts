import { rpc } from "@tinkered/core";
import { z } from "zod/mini";

import { workShape } from "./contract";

// The consumer's contract. A consumer asks for a thread and holds it under a lease: for a short
// time, with a number. It says "still here" to keep it. The server refuses a line under an old
// number (a fencing token), so a consumer that wakes up late can write nothing.

export const leaseShape = z.object({ thread: z.string(), number: z.number() });

export type Lease = z.infer<typeof leaseShape>;

/** Who asks for work, and for which agents. */
export const takeShape = z.object({ consumer: z.string(), agents: z.array(z.string()) });

/** Text of one part of a session, and where in the part it starts. The main part has no name. */
export const pieceShape = z.object({ part: z.string(), at: z.number(), text: z.string() });

export type Piece = z.infer<typeof pieceShape>;

/** The place that a reader of a session has come to. */
export const afterShape = z.object({ part: z.string(), at: z.number() });

/** The most text in one message of a session, in characters: far under the socket's limit. */
export const pieceSize = 100_000;

const gone = z.object({ kind: z.literal("gone") });

const calls = {
  /** Waits a while for a thread with work, for one of `agents`. */
  "work.take": {
    input: takeShape,
    output: z.discriminatedUnion("kind", [
      z.object({
        kind: z.literal("lease"),
        lease: leaseShape,
        /** How long the lease holds, from the take or from the last beat. */
        ms: z.number(),
        /** The agent the thread waits for. */
        agent: z.string(),
        /** What the agent shows at the server's model door. It ends with the lease. */
        key: z.string(),
      }),
      z.object({ kind: z.literal("none") }),
    ]),
  },
  "work.beat": {
    input: z.object({ lease: leaseShape }),
    output: z.discriminatedUnion("kind", [z.object({ kind: z.literal("held") }), gone]),
  },
  /**
   * Lines for the log. `count` numbers the tells of one lease from 1. A consumer that lost the
   * answer tells again under the same number, and the server writes it once (Kafka's idempotent
   * producer).
   */
  "work.tell": {
    input: z.object({ lease: leaseShape, count: z.number(), lines: z.array(workShape) }),
    output: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("told"), seq: z.number() }),
      gone,
    ]),
  },
  /** A task for another agent, in a thread below this one. The same call twice is one thread. */
  "work.hand": {
    input: z.object({
      lease: leaseShape,
      call: z.string(),
      agent: z.string(),
      task: z.string(),
    }),
    output: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("handed"), thread: z.string() }),
      z.object({ kind: z.literal("no-agent") }),
      gone,
    ]),
  },
  /**
   * A piece of an outside agent's own session. Each part of a session is one file of lines; the
   * piece goes to `at`, and what the file had from there on goes away. So the same piece twice is
   * there once, and a line that a crash cut is written over.
   */
  "work.save": {
    input: z.object({ lease: leaseShape, session: z.string(), ...pieceShape.shape }),
    output: z.discriminatedUnion("kind", [z.object({ kind: z.literal("saved") }), gone]),
  },
  /** The session's pieces after `after`, in order. An empty answer is the end. */
  "work.load": {
    input: z.object({
      lease: leaseShape,
      session: z.string(),
      after: afterShape,
    }),
    output: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("pieces"), pieces: z.array(pieceShape) }),
      gone,
    ]),
  },
  /** Gives the thread back before the lease ends. */
  "work.leave": {
    input: z.object({ lease: leaseShape }),
    output: z.discriminatedUnion("kind", [z.object({ kind: z.literal("left") }), gone]),
  },
};

export const workApi = rpc(calls);

/** The shapes of one call. */
export type WorkIn<K extends keyof typeof calls> = z.infer<(typeof calls)[K]["input"]>;
export type WorkOut<K extends keyof typeof calls> = z.infer<(typeof calls)[K]["output"]>;
export type WorkCall = keyof typeof calls;
