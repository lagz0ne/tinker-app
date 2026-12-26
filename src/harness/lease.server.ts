import { createHash, timingSafeEqual } from "node:crypto";

import { operation, resource, tag, transport } from "@tinkered/core";
import { z } from "zod/mini";

import { journal } from "./journal.server";
import { decide, fireDue } from "./retry.server";
import { type Piece, pieceShape, pieceSize, takeShape, workApi } from "./work";

// The server's side of the work: who holds a thread, and until when. All of it is on disk, next to
// the log, so a restart of the server takes no thread from a consumer that still works.

/** The agents that a person can name. A consumer says itself which of them it has. */
export const known = tag<string>({ label: "harness.known" });
/** How long a lease holds without a beat. */
export const leaseMs = tag<number>({ label: "harness.leaseMs", default: 15_000 });
/** How long one `take` waits for work. */
export const waitMs = tag<number>({ label: "harness.waitMs", default: 20_000 });
/** What a consumer must send as its token. With none set, no consumer from outside comes in. */
export const workToken = tag<string>({ label: "harness.workToken", default: "", secret: true });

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

const freeRow = z.nullable(
  z.object({
    thread: z.string(),
    lease: z.number(),
    agent: z.string(),
    turn: z.nullable(z.string()),
    consumer: z.nullable(z.string()),
    /** Its last consumer neither gave it back nor said that the turn failed. */
    lapsed: z.number(),
    /** The line of the last grant. */
    took: z.nullable(z.number()),
  }),
);

/** Finds the oldest free thread. A turn that its consumer left open counts as a try: one that ends
 * each consumer would go on for ever. */
const findFree = operation({
  label: "harness.findFree",
  input: z.extend(takeShape, { asked: z.number() }),
  depends: { names: known.all, store: journal.store, append: journal.append, decide },
  run: ({ names, store, append, decide }, { input: { consumer, agents, asked }, clock }) => {
    const wanted = {
      $now: clock.currentTimeMillis(),
      $asked: asked,
      $consumer: consumer,
      $first: names[0] ?? "",
      $agents: JSON.stringify(agents),
    };
    for (;;) {
      const free = freeRow.parse(store.free.get(wanted));
      if (!free?.turn || !free.lapsed) return free;

      const { thread, turn, took } = free;
      const through = took ?? 0;
      const note = `The consumer ${free.consumer} stopped in the turn.`;
      append.run({ input: { thread, body: { kind: "turn.fault", turn, note } } });
      const next = decide.run({ input: { thread, turn, through, note, lost: true } });
      if (next.kind === "now") return free;
    }
  },
});

/** Gives out the oldest free thread. The number goes up with each grant. */
const grant = operation({
  label: "harness.grant",
  input: z.extend(takeShape, { asked: z.number() }),
  depends: {
    leaseMs,
    store: journal.store,
    append: journal.append,
    digest,
    fireDue,
    findFree,
  },
  run: (deps, { input, clock, random }) => {
    const { leaseMs, store, append, digest, fireDue, findFree } = deps;
    const { consumer } = input;
    const now = clock.currentTimeMillis();
    return store.atomic(() => {
      fireDue.run();
      const free = findFree.run({ input });
      if (!free) return { kind: "none" as const };

      const { thread, agent } = free;
      const number = free.lease + 1;
      const hold = { $lease: number, $consumer: consumer, $until: now + leaseMs, $since: now };
      store.grant.run({ $thread: thread, ...hold });
      const key = random.uuid();
      const hash = digest.run({ input: key }).toString("hex");
      store.key.run({ $thread: thread, $lease: number, $hash: hash });
      append.run({ input: { thread, body: { kind: "taken", consumer, lease: number } } });
      return { kind: "lease" as const, lease: { thread, number }, ms: leaseMs, agent, key };
    });
  },
});

export const take = operation({
  label: "harness.takeWork",
  input: workApi["work.take"].input,
  depends: { grant, idle: journal.idle, waitMs, store: journal.store, stopping },
  run: async ({ grant, idle, waitMs, store, stopping }, { input, clock, signal }) => {
    const until = AbortSignal.any([signal, stopping]);
    const asked = clock.currentTimeMillis();
    const end = asked + waitMs;
    while (!until.aborted) {
      const got = grant.run({ input: { ...input, asked } });
      if (got.kind === "lease") return got;

      const now = clock.currentTimeMillis();
      if (now >= end) break;
      const { at } = z.object({ at: z.nullable(z.number()) }).parse(store.ends.get({ $now: now }));
      await idle.run({ input: { ms: Math.min(end, at ?? end) - now, until } });
    }
    return { kind: "none" as const };
  },
});

export const beat = operation({
  label: "harness.beat",
  input: workApi["work.beat"].input,
  depends: { leaseMs, store: journal.store },
  run: async ({ leaseMs, store }, { input: { lease }, clock }) => {
    const until = clock.currentTimeMillis() + leaseMs;
    const row = { $thread: lease.thread, $lease: lease.number, $until: until };
    return store.extend.get(row) ? { kind: "held" as const } : { kind: "gone" as const };
  },
});

const heldRow = z.nullable(z.object({ told: z.number(), seq: z.number() }));

/** Writes a consumer's lines, and the number of the tell, in one transaction. A turn that failed
 * gets its next time in it too. */
export const tell = operation({
  label: "harness.tell",
  input: workApi["work.tell"].input,
  depends: { store: journal.store, append: journal.append, decide },
  run: async ({ store, append, decide }, { input: { lease, count, lines } }) => {
    const { thread, number } = lease;
    return store.atomic(() => {
      const held = heldRow.parse(store.held.get({ $thread: thread, $lease: number }));
      if (!held) return { kind: "gone" as const };
      if (count <= held.told) return { kind: "told" as const, seq: held.seq };

      let { seq } = held;
      for (const body of lines) {
        seq = append.run({ input: { thread, body } });
        if (body.kind !== "turn.fault") continue;
        const { turn, note, after } = body;
        decide.run({ input: { thread, turn, through: seq, note, after, lost: false } });
      }
      store.heard.run({ $thread: thread, $told: count, $seq: seq });
      return { kind: "told" as const, seq };
    });
  },
});

export const hand = operation({
  label: "harness.hand",
  input: workApi["work.hand"].input,
  depends: {
    names: known.all,
    store: journal.store,
    view: journal.view,
    submit: journal.submit,
  },
  run: async ({ names, store, view, submit }, { input: { lease, call, agent, task } }) => {
    if (!store.held.get({ $thread: lease.thread, $lease: lease.number })) {
      return { kind: "gone" as const };
    }
    if (!names.includes(agent)) return { kind: "no-agent" as const };

    const thread = `${lease.thread}~${call}`;
    if (!view.run({ input: { thread } }).seq) {
      submit.run({ input: { thread, body: { kind: "user", text: task, agent } } });
    }
    return { kind: "handed" as const, thread };
  },
});

/** Keeps a piece of an agent's session. The text is stored as JSON, so a cut character stays. */
export const save = operation({
  label: "harness.save",
  input: workApi["work.save"].input,
  depends: { store: journal.store },
  run: async ({ store }, { input: { lease, session, part, at, text } }) => {
    const { thread, number } = lease;
    return store.atomic(() => {
      if (!store.held.get({ $thread: thread, $lease: number })) return { kind: "gone" as const };

      const place = { $thread: thread, $session: session, $part: part, $at: at };
      store.cut.run(place);
      store.save.run({ ...place, $text: JSON.stringify(text) });
      return { kind: "saved" as const };
    });
  },
});

/** Gives the next pieces of an agent's session, up to one message of them. */
export const load = operation({
  label: "harness.load",
  input: workApi["work.load"].input,
  depends: { store: journal.store },
  run: async ({ store }, { input: { lease, session, after } }) => {
    const { thread, number } = lease;
    if (!store.held.get({ $thread: thread, $lease: number })) return { kind: "gone" as const };

    const pieces: Piece[] = [];
    let size = 0;
    const from = { $thread: thread, $session: session, $part: after.part, $at: after.at };
    for (const row of store.pieces.iterate(from)) {
      const { part, at, text } = pieceShape.parse(row);
      pieces.push({ part, at, text: z.string().parse(JSON.parse(text)) });
      size += text.length;
      if (size >= pieceSize) break;
    }
    return { kind: "pieces" as const, pieces };
  },
});

export const leave = operation({
  label: "harness.leave",
  input: workApi["work.leave"].input,
  depends: { store: journal.store, stir: journal.stir },
  run: async ({ store, stir }, { input: { lease } }) => {
    if (!store.leave.get({ $thread: lease.thread, $lease: lease.number })) {
      return { kind: "gone" as const };
    }
    stir.run();
    return { kind: "left" as const };
  },
});

/** The name of the consumer inside the server. */
export const here = "server";

/** After a start: what the consumer inside the last process held is free at once. */
export const forget = operation({
  label: "harness.forget",
  depends: { store: journal.store },
  run: ({ store }) => {
    store.forget.run({ $consumer: here });
  },
});
