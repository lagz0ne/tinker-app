import { operation, type Operation, resource, type RunResult, tag } from "@tinkered/core";
import { z } from "zod/mini";

import { type Work, workShape } from "./contract";
import { journal } from "./journal.server";
import { type Lease, leaseShape, workApi, type WorkCall, type WorkIn, type WorkOut } from "./work";

// A thread that this consumer holds. Its lines leave in order, in groups: while one tell is on its
// way, the next lines wait together. A line that must be on disk before the work, such as a tool's
// intent, is awaited; a piece of text is not.

/** One call of the work contract: straight in the server's process, over rpc elsewhere. */
export type Call<K extends WorkCall> = Operation.Handle<Promise<WorkOut<K>>, WorkIn<K>>;

export const followShape = z.object({
  thread: z.string(),
  /** Called when the copy has each line there is. */
  current: z.optional(z.custom<() => void>()),
  until: z.instanceof(AbortSignal),
});

export const tellSlot = tag<Call<"work.tell">>({ label: "worker.tell" });
export const beatSlot = tag<Call<"work.beat">>({ label: "worker.beat" });
export const handSlot = tag<Call<"work.hand">>({ label: "worker.hand" });

/** Keeps this process's copy of a thread's log true. */
export const followSlot = tag<Operation.Handle<Promise<void>, z.infer<typeof followShape>>>({
  label: "worker.follow",
});

/** The most text in one message, in characters of JSON: under the socket's limit (1 MiB). A line
 * larger than that has no place on the log. */
export const lineSize = 250_000;

type Waiting = {
  readonly line: Work;
  readonly size: number;
  readonly done?: PromiseWithResolvers<number>;
};

export type Hold = {
  readonly lease: Lease;
  /** The lease's key for the server's model door. */
  readonly key: string;
  readonly out: Waiting[];
  /** Aborts when the thread is not ours any more. */
  readonly lost: AbortController;
  /** Aborts when the work is over, and only the last lines have to go. */
  readonly over: AbortController;
  /** Wakes `post`. */
  wake: () => void;
};

/** The threads that this consumer holds. */
export const holds = resource({ label: "worker.holds", factory: () => new Map<string, Hold>() });

/** The lease is over: each line that waits fails, so the work behind it never starts. */
export const lose = operation({
  label: "worker.lose",
  input: z.object({ hold: z.custom<Hold>(), why: z.string() }),
  run: (_, { input: { hold, why }, log }) => {
    if (hold.lost.signal.aborted) return;
    log.warn("worker lost a thread", { thread: hold.lease.thread, why });
    hold.lost.abort(new Error(`This consumer does not hold ${hold.lease.thread}: ${why}`));
    for (const { done } of hold.out.splice(0)) done?.reject(hold.lost.signal.reason);
    hold.wake();
  },
});

const isLink = operation({
  label: "worker.isLink",
  input: z.object({ error: z.unknown() }),
  run: (_, { input: { error } }) => workApi.fault.is(error) && error.fault === "link",
});

type Verdict = "ok" | "retry" | "lost";

/** What an answer means for the hold. A lost link is worth another try, after a wait. */
export const judge = operation({
  label: "worker.judge",
  input: z.object({ hold: z.custom<Hold>(), got: z.custom<RunResult<{ kind: string }>>() }),
  depends: { isLink, lose },
  run: async ({ isLink, lose }, { input: { hold, got }, clock }): Promise<Verdict> => {
    const lost = hold.lost.signal;
    if (lost.aborted) return "lost";
    if (got.status === "success" && got.value.kind !== "gone") return "ok";

    const error = got.status === "failed" ? got.error : undefined;
    if (isLink.run({ input: { error } })) {
      await clock.sleep(250, lost).catch(() => undefined);
      return lost.aborted ? "lost" : "retry";
    }
    const why = got.status === "success" ? "another one took it" : String(error);
    lose.run({ input: { hold, why } });
    return "lost";
  },
});

/** Sends one group until the server has it, or the lease is lost. */
const deliver = operation({
  label: "worker.deliver",
  input: z.object({ hold: z.custom<Hold>(), count: z.number(), group: z.custom<Waiting[]>() }),
  depends: { tell: tellSlot.required, judge },
  run: async ({ tell, judge }, { input: { hold, count, group } }) => {
    const lines = group.map((each) => each.line);
    let verdict: Verdict = "retry";
    while (verdict === "retry") {
      const got = await tell.settle({ input: { lease: hold.lease, count, lines } });
      verdict = await judge.run({ input: { hold, got } });
      if (verdict !== "ok" || got.status !== "success" || got.value.kind !== "told") continue;

      const { seq } = got.value;
      hold.out.splice(0, group.length);
      for (const { done } of group) done?.resolve(seq);
    }
  },
});

/** The next lines for one message. */
const nextGroup = operation({
  label: "worker.nextGroup",
  input: z.object({ out: z.custom<readonly Waiting[]>() }),
  run: (_, { input: { out } }) => {
    let room = lineSize;
    const full = out.findIndex(({ size }, n) => (room -= size) < 0 && n > 0);
    return out.slice(0, Math.min(64, full < 0 ? out.length : full));
  },
});

/** Sends the lines of a hold, until its work is over and none is left. */
export const post = operation({
  label: "worker.post",
  input: z.object({ hold: z.custom<Hold>() }),
  depends: { nextGroup, deliver },
  run: async ({ nextGroup, deliver }, { input: { hold } }) => {
    for (let count = 1; !hold.lost.signal.aborted;) {
      const group = nextGroup.run({ input: { out: hold.out } });
      if (group.length) {
        await deliver.run({ input: { hold, count, group } });
        count += 1;
        continue;
      }
      if (hold.over.signal.aborted) return;

      const woken = Promise.withResolvers<void>();
      hold.wake = woken.resolve;
      await woken.promise;
    }
  },
});

/** One "still here", and what the server said to it before `end`. */
const beatOnce = operation({
  label: "worker.beatOnce",
  input: z.object({ lease: leaseShape, ms: z.number(), until: z.instanceof(AbortSignal) }),
  depends: { beat: beatSlot.required },
  run: async ({ beat }, { input: { lease, ms, until }, clock }) => {
    const answer = beat.settle({ input: { lease } });
    const late = clock.sleep(ms, until).catch(() => undefined);
    const got = await Promise.race([answer, late]);
    return got?.status === "success" ? got.value : { kind: "silent" as const };
  },
});

/** Says "still here" three times in a lease. With no answer until its end, the thread is lost. */
export const pulse = operation({
  label: "worker.pulse",
  input: z.object({ hold: z.custom<Hold>(), ms: z.number(), from: z.number() }),
  depends: { beatOnce, lose },
  run: async ({ beatOnce, lose }, { input: { hold, ms, from }, clock }) => {
    const until = AbortSignal.any([hold.over.signal, hold.lost.signal]);
    const { lease } = hold;
    let end = from + ms;
    while (!until.aborted) {
      await clock.sleep(ms / 3, until).catch(() => undefined);
      if (until.aborted) return;

      const asked = clock.currentTimeMillis();
      const said = await beatOnce.run({ input: { lease, ms: ms / 3, until } });
      if (said.kind === "held") end = asked + ms;
      if (said.kind === "gone") lose.run({ input: { hold, why: "another one took it" } });
      if (clock.currentTimeMillis() >= end) {
        lose.run({ input: { hold, why: "the server did not answer" } });
      }
    }
  },
});

const lineShape = z.object({ thread: z.string(), line: workShape });

/** Puts a line on the log, and waits until it is on disk and in this process's copy. */
export const write = operation({
  label: "worker.write",
  input: lineShape,
  depends: { holds, grown: journal.grown },
  run: async ({ holds, grown }, { input: { thread, line } }) => {
    const hold = holds.get(thread);
    if (!hold) throw new Error(`This consumer does not hold ${thread}.`);
    hold.lost.signal.throwIfAborted();
    const size = JSON.stringify(line).length;
    if (size > lineSize) throw new Error(`A ${line.kind} of ${size} characters is too large.`);

    const done = Promise.withResolvers<number>();
    hold.out.push({ line, size, done });
    hold.wake();
    const seq = await done.promise;
    await grown.run({ input: { thread, after: seq - 1, until: hold.lost.signal } });
    hold.lost.signal.throwIfAborted();
  },
});

/** Puts a line on the log, and waits for nothing. A later `write` waits for this one too. */
export const say = operation({
  label: "worker.say",
  input: lineShape,
  depends: { holds },
  run: ({ holds }, { input: { thread, line } }) => {
    const hold = holds.get(thread);
    if (!hold || hold.lost.signal.aborted) return;
    hold.out.push({ line, size: JSON.stringify(line).length });
    hold.wake();
  },
});

/** Gives a task to another agent: any consumer can take it. */
export const handOver = operation({
  label: "worker.handOver",
  input: z.object({ thread: z.string(), call: z.string(), agent: z.string(), task: z.string() }),
  depends: { holds, hand: handSlot.required, judge },
  run: async ({ holds, hand, judge }, { input: { thread, ...task } }) => {
    const hold = holds.get(thread);
    if (!hold) throw new Error(`This consumer does not hold ${thread}.`);

    for (;;) {
      const got = await hand.settle({ input: { lease: hold.lease, ...task } });
      await judge.run({ input: { hold, got } });
      hold.lost.signal.throwIfAborted();
      if (got.status === "success" && got.value.kind !== "gone") return got.value;
    }
  },
});

/** Follows a thread in this process's copy, until `until`. The copy goes away with its last
 * follower. */
export const follow = operation({
  label: "worker.followThread",
  input: followShape,
  depends: { follow: followSlot.required, open: journal.open, shut: journal.shut },
  run: async ({ follow, open, shut }, { input }) => {
    const { thread } = input;
    open.run({ input: { thread } });
    try {
      await follow.run({ input });
    } finally {
      shut.run({ input: { thread } });
    }
  },
});

/** The key that the agent of this thread shows at the server's model door. */
export const modelKey = operation({
  label: "worker.modelKey",
  input: z.object({ thread: z.string() }),
  depends: { holds },
  run: ({ holds }, { input: { thread } }) => {
    const hold = holds.get(thread);
    if (!hold) throw new Error(`This consumer does not hold ${thread}.`);
    return hold.key;
  },
});

export const holdOf = operation({
  label: "worker.holdOf",
  input: z.object({ lease: leaseShape, key: z.string() }),
  depends: { holds },
  run: ({ holds }, { input: { lease, key } }): Hold => {
    const hold: Hold = {
      lease,
      key,
      out: [],
      lost: new AbortController(),
      over: new AbortController(),
      wake: () => undefined,
    };
    holds.set(lease.thread, hold);
    return hold;
  },
});
