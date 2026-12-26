import { createHash, timingSafeEqual } from "node:crypto";

import { operation, resource, tag, transport } from "@tinkered/core";
import { z } from "zod/mini";

import type { Body } from "./contract";
import { decide } from "./retry.server";
import { logSlot, queueSlot, type Taken } from "./slots";
import { add, type Draft, known, work } from "./state.server";
import { change, count, free, idle, load as loadThread, pollMs, wake } from "./thread.server";
import { leaseShape, type Piece, pieceSize, takeShape, workApi } from "./work";

// The server's side of the work: who holds a thread, and until when. The queue keeps the time of a
// hold. The log keeps its number, and only the log says who may write: a queue that is wrong costs
// time, and never a line.

/** How long a lease holds without a beat. */
export const leaseMs = tag<number>({ label: "harness.leaseMs", default: 15_000 });
/** How long one `take` waits for work. */
export const waitMs = tag<number>({ label: "harness.waitMs", default: 20_000 });
/** What a consumer must send as its token. With none set, no consumer from outside comes in. */
export const workToken = tag<string>({ label: "harness.workToken", default: "", secret: true });
/** The name of the consumer inside this server. Two servers on one queue have two names. */
export const here = tag<string>({ label: "harness.here", default: "server" });

/** Aborts when the server begins to close. */
const stopping = resource({ label: "harness.stopping", factory: (_, { closing }) => closing });

export const digest = operation({
  label: "harness.digest",
  input: z.string(),
  run: (_, { input }) => createHash("sha256").update(input).digest(),
});

/** Lets in a consumer that has the token. */
export const consumersOnly = operation({
  label: "harness.consumersOnly",
  input: transport.hook.start,
  depends: { workToken, digest },
  run: ({ workToken, digest }, { input }) => {
    const given = digest.run({ input: input.meta.token ?? "" });
    if (workToken && timingSafeEqual(given, digest.run({ input: workToken }))) return undefined;
    return input.refuse({ token: true });
  },
});

/** A turn that its consumer left open counts as a try: one that ends each consumer would go on for
 * ever. */
const settleLost = operation({
  label: "harness.settleLost",
  input: z.object({ draft: z.custom<Draft>(), lapsed: z.optional(z.number()) }),
  depends: { add, decide },
  run: ({ add, decide }, { input: { draft, lapsed }, clock }): Draft => {
    const { turn: open, left, consumer, since, took: through } = draft.state;
    if (!open || left) return draft;

    const { id: turn } = open;
    const note = `The consumer ${consumer} stopped in the turn.`;
    const next = add.run({ input: { draft, bodies: [{ kind: "turn.fault", turn, note }] } });
    // The queue lost the hold: no one knows when it ended.
    const ran = lapsed === undefined ? 0 : clock.currentTimeMillis() - lapsed - since;
    return decide.run({ input: { draft: next, turn, through, note, ran, lost: true } });
  },
});

const itemShape = z.object({
  thread: z.string(),
  receipt: z.string(),
  lapsed: z.optional(z.number()),
});

/** Writes the hold on the log, if the thread still has work for one of these agents. The number
 * goes up with each hold. */
const hold = operation({
  label: "harness.hold",
  input: z.extend(takeShape, { item: itemShape }),
  depends: { change, settleLost, work, add, digest },
  run: async (deps, { input: { consumer, agents, item }, random }) => {
    const { change, settleLost, work, add, digest } = deps;
    const { thread, receipt, lapsed } = item;
    const secret = random.uuid();
    const hash = digest.run({ input: secret }).toString("hex");

    const { state } = await change.run({
      input: {
        thread,
        rule: (now) => {
          const draft = settleLost.run({ input: { draft: now, lapsed } });
          const agent = work.run({ input: { state: draft.state } });
          if (agent === undefined || !agents.includes(agent)) {
            // The last try ended the turn, and no more words wait: only that goes to the log.
            const over = { ...draft, state: { ...draft.state, left: true } };
            return draft.lines.length ? over : undefined;
          }

          const taken: Body = { kind: "taken", consumer, lease: draft.state.lease + 1 };
          const next = add.run({ input: { draft, bodies: [taken] } });
          return { ...next, state: { ...next.state, receipt, hash } };
        },
      },
    });
    const agent = work.run({ input: { state } });
    if (state.receipt !== receipt || agent === undefined) return { kind: "none" as const, agent };
    return { kind: "held" as const, agent, number: state.lease, secret };
  },
});

/** The key names its lease, so the model's door finds it with no table of keys. */
export const keyOf = operation({
  label: "harness.keyOf",
  input: z.object({ lease: leaseShape, secret: z.string() }),
  run: (_, { input: { lease, secret } }) =>
    `${Buffer.from(JSON.stringify(lease)).toString("base64url")}.${secret}`,
});

/** Gives out the oldest free thread. */
const grant = operation({
  label: "harness.grant",
  input: z.extend(takeShape, { item: itemShape }),
  depends: { leaseMs, queue: queueSlot.required, hold, keyOf },
  run: async ({ leaseMs, queue, hold, keyOf }, { input }) => {
    const { thread, receipt } = input.item;
    const got = await hold.run({ input });
    if (got.kind === "held") {
      const { number, agent, secret } = got;
      const lease = { thread, number };
      const key = keyOf.run({ input: { lease, secret } });
      return { kind: "lease" as const, lease, ms: leaseMs, agent, key };
    }

    // The queue was behind the log: the work is over, or it is for another agent now.
    if (got.agent !== undefined) await queue.push({ thread, agent: got.agent });
    await queue.done({ thread, receipt, again: false });
    return { kind: "none" as const };
  },
});

/** Whether this item is a thread that the taker lost while this take waited. Such a taker may be
 * frozen: it must ask again for the thread. */
const isOwn = operation({
  label: "harness.isOwn",
  input: z.object({ consumer: z.string(), asked: z.number(), item: itemShape }),
  depends: { loadThread },
  run: async ({ loadThread }, { input: { consumer, asked, item }, clock }) => {
    if (item.lapsed === undefined) return false;
    if (clock.currentTimeMillis() - item.lapsed <= asked) return false;
    const { state } = await loadThread.run({ input: { thread: item.thread } });
    return state.consumer === consumer;
  },
});

/** One look in the queue. */
const look = operation({
  label: "harness.look",
  input: z.extend(takeShape, { asked: z.number() }),
  depends: { leaseMs, queue: queueSlot.required, isOwn, grant, wake },
  run: async ({ leaseMs, queue, isOwn, grant, wake }, { input }) => {
    const { consumer, agents, asked } = input;
    const item: Taken = await queue.take({ holder: consumer, agents, ms: leaseMs });
    if (item.kind === "none") return { kind: "wait" as const, ms: item.next };
    if (!(await isOwn.run({ input: { consumer, asked, item } }))) {
      const got = await grant.run({ input: { consumer, agents, item } });
      return got.kind === "lease" ? got : { kind: "next" as const };
    }

    await queue.done({ thread: item.thread, receipt: item.receipt, again: true });
    wake.run({ input: { name: free } });
    return { kind: "none" as const };
  },
});

export const take = operation({
  label: "harness.takeWork",
  input: workApi["work.take"].input,
  depends: { look, count, idle, waitMs, pollMs, stopping },
  run: async ({ look, count, idle, waitMs, pollMs, stopping }, { input, clock, signal }) => {
    const until = AbortSignal.any([signal, stopping]);
    const asked = clock.currentTimeMillis();
    const end = asked + waitMs;
    while (!until.aborted) {
      const since = count.run({ input: { name: free } });
      const got = await look.run({ input: { ...input, asked } });
      if (got.kind === "lease" || got.kind === "none") return got;
      if (got.kind === "next") continue;

      const left = end - clock.currentTimeMillis();
      if (left <= 0) break;
      const ms = Math.min(left, pollMs, got.ms ?? left);
      await idle.run({ input: { name: free, since, ms, until } });
    }
    return { kind: "none" as const };
  },
});

export const beat = operation({
  label: "harness.beat",
  input: workApi["work.beat"].input,
  depends: { leaseMs, queue: queueSlot.required, loadThread },
  run: async ({ leaseMs, queue, loadThread }, { input: { lease } }) => {
    const { thread, number } = lease;
    const { state } = await loadThread.run({ input: { thread } });
    if (state.lease !== number) return { kind: "gone" as const };

    const kept = await queue.keep({ thread, receipt: state.receipt, ms: leaseMs });
    return kept ? { kind: "held" as const } : { kind: "gone" as const };
  },
});

/** Adds a consumer's lines. A turn that failed gets its next time with them. */
const addTold = operation({
  label: "harness.addTold",
  input: z.object({ draft: z.custom<Draft>(), lines: z.custom<readonly Body[]>() }),
  depends: { add, decide },
  run: ({ add, decide }, { input: { draft, lines }, clock }): Draft =>
    lines.reduce((now, body) => {
      const next = add.run({ input: { draft: now, bodies: [body] } });
      if (body.kind !== "turn.fault") return next;

      const { turn, note, after } = body;
      const { fault: through, since } = next.state;
      const ran = clock.currentTimeMillis() - since;
      return decide.run({
        input: { draft: next, turn, through, note, ran, after, lost: false },
      });
    }, draft),
});

/** Writes a consumer's lines and the number of the tell, once. */
export const tell = operation({
  label: "harness.tell",
  input: workApi["work.tell"].input,
  depends: { change, addTold, queue: queueSlot.required },
  run: async ({ change, addTold, queue }, { input: { lease, count, lines } }) => {
    const { thread, number } = lease;
    const { wrote, state } = await change.run({
      input: {
        thread,
        rule: (draft) => {
          if (draft.state.lease !== number || count <= draft.state.told) return undefined;
          const next = addTold.run({ input: { draft, lines } });
          return { ...next, state: { ...next.state, told: count, toldSeq: next.state.seq } };
        },
      },
    });
    if (state.lease !== number) return { kind: "gone" as const };

    // The hold ends with the failure: the word of the consumer that it leaves can get lost. With no
    // answer from the queue, the hold runs out by itself.
    if (wrote && state.wait) await queue.done({ thread, receipt: state.receipt, again: false });
    return { kind: "told" as const, seq: state.toldSeq };
  },
});

export const hand = operation({
  label: "harness.hand",
  input: workApi["work.hand"].input,
  depends: { names: known.all, loadThread, change, add },
  run: async ({ names, loadThread, change, add }, { input: { lease, call, agent, task } }) => {
    const { state } = await loadThread.run({ input: { thread: lease.thread } });
    if (state.lease !== lease.number) return { kind: "gone" as const };
    if (!names.includes(agent)) return { kind: "no-agent" as const };

    const thread = `${lease.thread}~${call}`;
    const body: Body = { kind: "user", text: task, agent };
    await change.run({
      input: {
        thread,
        rule: (draft) =>
          draft.state.seq ? undefined : add.run({ input: { draft, bodies: [body] } }),
      },
    });
    return { kind: "handed" as const, thread };
  },
});

/** Keeps a piece of an agent's session. */
export const save = operation({
  label: "harness.save",
  input: workApi["work.save"].input,
  depends: { change },
  run: async ({ change }, { input: { lease, ...piece } }) => {
    const { wrote } = await change.run({
      input: {
        thread: lease.thread,
        rule: (now) => (now.state.lease === lease.number ? { ...now, piece } : undefined),
      },
    });
    return wrote ? { kind: "saved" as const } : { kind: "gone" as const };
  },
});

/** Gives the next pieces of an agent's session, up to one message of them. */
export const load = operation({
  label: "harness.load",
  input: workApi["work.load"].input,
  depends: { log: logSlot.required, loadThread },
  run: async ({ log, loadThread }, { input: { lease, session, after } }) => {
    const { thread, number } = lease;
    const { state } = await loadThread.run({ input: { thread } });
    if (state.lease !== number) return { kind: "gone" as const };

    const pieces: Piece[] = [];
    let size = 0;
    for (const piece of await log.pieces({ thread, session, after, most: 32 })) {
      pieces.push(piece);
      size += piece.text.length;
      if (size >= pieceSize) break;
    }
    return { kind: "pieces" as const, pieces };
  },
});

export const leave = operation({
  label: "harness.leave",
  input: workApi["work.leave"].input,
  depends: { change, work, queue: queueSlot.required, wake },
  run: async ({ change, work, queue, wake }, { input: { lease } }) => {
    const { thread, number } = lease;
    const { wrote, state } = await change.run({
      input: {
        thread,
        rule: ({ state, ...now }) =>
          state.lease === number
            ? { ...now, state: { ...state, lease: number + 1, left: true } }
            : undefined,
      },
    });
    if (!wrote) return { kind: "gone" as const };

    const again = work.run({ input: { state } }) !== undefined;
    await queue.done({ thread, receipt: state.receipt, again });
    wake.run({ input: { name: free } });
    return { kind: "left" as const };
  },
});

/** The lease that a key names. */
const namedBy = operation({
  label: "harness.namedBy",
  input: z.object({ name: z.string() }),
  run: (_, { input: { name } }) => {
    try {
      const said: unknown = JSON.parse(Buffer.from(name, "base64url").toString());
      return leaseShape.safeParse(said).data;
    } catch {
      return undefined;
    }
  },
});

/** Whether a key is of a hold that has time now. */
export const checkKey = operation({
  label: "harness.checkKey",
  input: z.object({ key: z.string() }),
  depends: { namedBy, loadThread, queue: queueSlot.required, digest },
  run: async ({ namedBy, loadThread, queue, digest }, { input: { key } }) => {
    const [name = "", secret = ""] = key.split(".");
    const lease = namedBy.run({ input: { name } });
    if (!lease) return { kind: "gone" as const };

    const { thread, number } = lease;
    const { state } = await loadThread.run({ input: { thread } });
    const hash = digest.run({ input: secret }).toString("hex");
    if (state.lease !== number || state.hash !== hash) return { kind: "gone" as const };
    // The next beat can still save it: the server was away, or the consumer was slow.
    const held = await queue.held({ thread, receipt: state.receipt });
    return held ? { kind: "open" as const } : { kind: "late" as const };
  },
});

/** After a start: what the consumer inside the last process held is free at once. */
export const forget = operation({
  label: "harness.forget",
  depends: { here, queue: queueSlot.required },
  run: ({ here, queue }) => queue.release(here),
});
