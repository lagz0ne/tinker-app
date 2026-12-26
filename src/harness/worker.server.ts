import { capsule, operation, resource, type RunResult, tag } from "@tinkered/core";
import { z } from "zod/mini";

import { agent, agentName, type Ended } from "./agent.server";
import {
  beatSlot,
  type Call,
  follow,
  followShape,
  followSlot,
  handOver,
  handSlot,
  holdOf,
  holds,
  lose,
  modelKey,
  post,
  pulse,
  say,
  tellSlot,
  write,
} from "./hold.server";
import { journal } from "./journal.server";
import { loadSession, loadSlot, saveSession, saveSlot } from "./session.server";
import { leaseShape } from "./work";

// The consumer: it takes threads and runs their turns with its agents. The same code runs inside
// the server and in a process of its own; only the slots differ.

/** The name that the log shows. */
const consumer = tag<string>({ label: "worker.consumer" });
const takeSlot = tag<Call<"work.take">>({ label: "worker.take" });
const leaveSlot = tag<Call<"work.leave">>({ label: "worker.leave" });

/** Aborts when this process begins to close. */
const stopping = resource({ label: "worker.stopping", factory: (_, { closing }) => closing });

/** The turn that a thread needs now: the one a lost consumer left open, or one for a new
 * submission. */
const nextTurn = operation({
  label: "worker.nextTurn",
  input: z.object({ thread: z.string(), agent: z.string() }),
  depends: { names: agentName.all, view: journal.view, write },
  run: async ({ names, view, write }, { input: { thread, agent }, random }) => {
    const now = view.run({ input: { thread } });
    const said = now.items.findLast((item) => item.kind === "user")?.seq ?? 0;
    const { turn: open } = now;
    if (open && !open.end) {
      return { kind: "turn" as const, turn: open.id, name: open.agent, said, resumed: true };
    }
    // For an agent that is not here, another consumer takes the thread.
    const name = now.agent ?? agent;
    if (said <= now.through || !names.includes(name)) return { kind: "none" as const };

    const turn = random.uuid();
    await write.run({ input: { thread, line: { kind: "turn.open", turn, agent: name } } });
    return { kind: "turn" as const, turn, name, said, resumed: false };
  },
});

/** The line that an agent's run leaves on the log. A stopped run leaves none: the next consumer
 * goes on with the turn. After a failure that may pass, the turn stays open too. */
const endOf = operation({
  label: "worker.endOf",
  input: z.object({
    ran: z.custom<RunResult<Ended> | undefined>(),
    turn: z.string(),
    said: z.number(),
  }),
  run: (_, { input: { ran, turn, said } }) => {
    const failed = { kind: "turn.close" as const, turn, end: "failed" as const, through: said };
    if (!ran) return { ...failed, note: "There is no such agent." };
    if (ran.status === "failed") return { ...failed, note: String(ran.error) };
    if (ran.status === "cancelled" || ran.value.kind === "stopped") return undefined;

    const { kind: end, ...rest } = ran.value;
    if (end === "again") {
      return { kind: "turn.fault" as const, turn, note: ran.value.note, ...rest };
    }
    return { ...failed, end, ...rest };
  },
});

/** Runs the thread's next turn. It answers whether one more can follow at once. */
const oneTurn = operation({
  label: "worker.oneTurn",
  input: z.object({ thread: z.string(), agent: z.string(), until: z.instanceof(AbortSignal) }),
  depends: { agents: agent.all, names: agentName.all, nextTurn, endOf, write },
  run: async (deps, { input: { thread, agent, until } }) => {
    const { agents, names, nextTurn, endOf, write } = deps;
    const next = await nextTurn.run({ input: { thread, agent } });
    if (next.kind === "none") return false;

    const { turn, name, resumed, said } = next;
    const chosen = agents[names.indexOf(name)];
    const ran = await chosen?.settle({ input: { thread, turn, resumed, until } });
    const line = endOf.run({ input: { ran, turn, said } });
    const whole = line?.kind === "turn.close" && line.end === "done";
    if (!line || (until.aborted && !whole)) return false;

    await write.run({ input: { thread, line } });
    return line.kind === "turn.close";
  },
});

/** Runs a thread's turns, one after the other, until no submission waits, or a turn has to. */
const drive = operation({
  label: "worker.drive",
  input: z.object({ thread: z.string(), agent: z.string(), until: z.instanceof(AbortSignal) }),
  depends: { oneTurn },
  run: async ({ oneTurn }, { input }) => {
    while (!input.until.aborted && (await oneTurn.run({ input })));
  },
});

/** Holds one thread: the copy of its log, its beats, its lines and its turns, side by side. */
const keep = operation({
  label: "worker.keep",
  input: z.object({
    lease: leaseShape,
    key: z.string(),
    ms: z.number(),
    agent: z.string(),
    from: z.number(),
  }),
  depends: {
    holdOf,
    holds,
    post,
    pulse,
    drive,
    follow: followSlot.required,
    leave: leaveSlot.required,
    stopping,
  },
  run: async (deps, { input: { lease, key, ms, agent, from }, log }) => {
    const { thread } = lease;
    const hold = deps.holdOf.run({ input: { lease, key } });
    const { lost, over } = hold;
    const until = AbortSignal.any([deps.stopping, lost.signal]);

    const ready = Promise.withResolvers<void>();
    until.addEventListener("abort", () => ready.resolve(), { once: true });
    const done = AbortSignal.any([over.signal, lost.signal]);
    const beside = [
      deps.pulse.settle({ input: { hold, ms, from } }),
      deps.follow.settle({ input: { thread, current: ready.resolve, until: done } }),
    ];
    const posting = deps.post.settle({ input: { hold } });
    await ready.promise;

    const ran = await deps.drive.settle({ input: { thread, agent, until } });
    if (ran.status === "failed" && !until.aborted) {
      log.error("worker.keep failed", { thread, error: String(ran.error) });
    }
    over.abort();
    hold.wake();
    await Promise.all([posting, ...beside]);
    deps.holds.delete(thread);
    if (!lost.signal.aborted) await deps.leave.settle({ input: { lease } });
  },
});

/** This consumer has the thread under a new number while its old work on it still ends: that work
 * must stop first, or two agents run one thread. */
const settleOld = operation({
  label: "worker.settleOld",
  input: z.object({ thread: z.string(), old: z.custom<Promise<unknown> | undefined>() }),
  depends: { holds, lose },
  run: async ({ holds, lose }, { input: { thread, old } }) => {
    const hold = holds.get(thread);
    if (hold) lose.run({ input: { hold, why: "it has a newer lease" } });
    await old;
  },
});

/** Takes threads as long as the process runs: side by side, one turn at a time in each. */
const pump = operation({
  label: "worker.pump",
  depends: { consumer, names: agentName.all, take: takeSlot.required, settleOld, keep, stopping },
  run: async ({ consumer, names, take, settleOld, keep, stopping }, { clock, log }) => {
    const running = new Map<string, Promise<unknown>>();
    let wait = 250;
    while (!stopping.aborted) {
      const from = clock.currentTimeMillis();
      const got = await take.settle({ input: { consumer, agents: [...names] }, signal: stopping });
      if (got.status === "success") {
        wait = 250;
        if (got.value.kind === "none") continue;

        const { lease, key, ms, agent } = got.value;
        const { thread } = lease;
        const one = settleOld
          .run({ input: { thread, old: running.get(thread) } })
          .then(() => keep.settle({ input: { lease, key, ms, agent, from } }))
          .then(() => {
            if (running.get(thread) === one) running.delete(thread);
          });
        running.set(thread, one);
        continue;
      }

      if (stopping.aborted) break;
      log.warn("worker.pump got no work", { error: String(got.status === "failed" && got.error) });
      await clock.sleep(wait, stopping).catch(() => undefined);
      wait = Math.min(wait * 2, 5000);
    }
    await Promise.all(running.values());
  },
});

/** The `follow` of the consumer inside the server: its copy is the log itself. */
const stay = operation({
  label: "worker.stay",
  input: followShape,
  run: async (_, { input }) => input.current?.(),
});

export const worker = capsule({
  label: "worker",
  config: {
    consumer: consumer.required,
    agents: agent.all,
    names: agentName.all,
    take: takeSlot.required,
    beat: beatSlot.required,
    tell: tellSlot.required,
    hand: handSlot.required,
    save: saveSlot.required,
    load: loadSlot.required,
    leave: leaveSlot.required,
    follow: followSlot.required,
  },
  exports: { write, say, handOver, modelKey, saveSession, loadSession, followThread: follow, stay },
  hooks: {
    async start({ next, run }) {
      await next();
      void run(pump, {}, { role: "worker", explain: "Runs the threads that have work" });
    },
  },
});
