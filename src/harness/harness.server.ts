import { capsule, channel, operation, resource, type RunResult } from "@tinkered/core";
import { z } from "zod/mini";

import { agent, agentName, type Ended } from "./agent.server";
import { harnessApi } from "./contract";
import { journal } from "./journal.server";
import { actText, segments } from "./surface";
import type { Asked, Step, View } from "./view";

// The orchestration loop, and the page's calls.

/** Aborts when the server begins to close. */
const stopping = resource({ label: "harness.stopping", factory: (_, { closing }) => closing });

/** The turn that a thread needs now: the one a crash left open, or one for a new submission. */
const nextTurn = operation({
  label: "harness.nextTurn",
  input: z.object({ thread: z.string() }),
  depends: { names: agentName.all, view: journal.view, append: journal.append },
  run: ({ names, view, append }, { input: { thread }, random }) => {
    const now = view.run({ input: { thread } });
    const said = now.items.findLast((item) => item.kind === "user")?.seq ?? 0;
    if (now.turn && !now.turn.end) {
      return {
        kind: "turn" as const,
        turn: now.turn.id,
        name: now.turn.agent,
        said,
        resumed: true,
      };
    }
    if (said <= now.through) return { kind: "none" as const };

    const turn = random.uuid();
    const name = now.agent ?? names[0] ?? "";
    append.run({ input: { thread, body: { kind: "turn.open", turn, agent: name } } });
    return { kind: "turn" as const, turn, name, said, resumed: false };
  },
});

/** How an agent's run ends the turn on the log. A stopped run ends nothing: the next start goes
 * on with the turn. */
const endOf = operation({
  label: "harness.endOf",
  input: z.object({ ran: z.custom<RunResult<Ended> | undefined>(), said: z.number() }),
  run: (_, { input: { ran, said } }) => {
    if (!ran) return { end: "failed" as const, through: said, note: "There is no such agent." };
    if (ran.status === "failed") {
      return { end: "failed" as const, through: said, note: String(ran.error) };
    }
    if (ran.status === "cancelled" || ran.value.kind === "stopped") return undefined;

    const { kind: end, ...rest } = ran.value;
    return { end, ...rest };
  },
});

/** Runs a thread's turns, one after the other, until no submission waits. */
const drive = operation({
  label: "harness.drive",
  input: z.object({ thread: z.string() }),
  depends: {
    agents: agent.all,
    names: agentName.all,
    stopping,
    nextTurn,
    endOf,
    append: journal.append,
  },
  run: async ({ agents, names, stopping, nextTurn, endOf, append }, { input: { thread } }) => {
    while (!stopping.aborted) {
      const next = nextTurn.run({ input: { thread } });
      if (next.kind === "none") return;

      const { turn, name, resumed, said } = next;
      const chosen = agents[names.indexOf(name)];
      const ran = await chosen?.settle({ input: { thread, turn, resumed, until: stopping } });
      const end = endOf.run({ input: { ran, said } });
      if (!end || (stopping.aborted && end.end === "failed")) return;
      append.run({ input: { thread, body: { kind: "turn.close", turn, ...end } } });
    }
  },
});

/** Takes the queue: threads side by side, one turn at a time in each. */
const pump = operation({
  label: "harness.pump",
  depends: { drive, take: journal.take, release: journal.release, stopping },
  run: async ({ drive, take, release, stopping }) => {
    const running = new Set<Promise<unknown>>();
    while (!stopping.aborted) {
      for (const thread of await take.run({ input: { until: stopping } })) {
        const one = drive.settle({ input: { thread } }).then(() => {
          running.delete(one);
          release.run({ input: { thread } });
        });
        running.add(one);
      }
    }
    await Promise.all(running);
  },
});

/** The way out: the log from `after`, then each new line. */
const events = operation({
  label: "harness.events",
  input: z.object({ thread: z.string(), after: z.number() }),
  depends: { read: journal.read, grown: journal.grown, out: channel.required },
  run: async ({ read, grown, out }, { input }) => {
    const { thread } = input;
    let { after } = input;
    let told = false;
    while (!out.closed.aborted) {
      for (const event of read.run({ input: { thread, after } })) {
        out.send({ kind: "line", event });
        after = event.seq;
      }
      if (!told) out.send({ kind: "current" });
      told = true;
      await grown.run({ input: { thread, after, until: out.closed } });
    }
  },
});

/** The questions of a thread that wait for the person. */
const waiting = operation({
  label: "harness.waiting",
  input: z.object({ view: z.custom<View>() }),
  run: (_, { input: { view } }) =>
    view.items.filter((i): i is Asked => i.kind === "call" && i.name === "ui_ask" && !i.end),
});

const send = operation({
  label: "harness.send",
  input: z.object({
    thread: z.string(),
    text: z.string(),
    agent: z.optional(z.string()),
  }),
  depends: {
    names: agentName.all,
    view: journal.view,
    append: journal.append,
    submit: journal.submit,
    waiting,
  },
  run: ({ names, view, append, submit, waiting }, { input: { thread, text, agent } }) => {
    if (agent !== undefined && !names.includes(agent)) {
      return { kind: "no-agent" as const, agents: [...names] };
    }

    const seq = submit.run({ input: { thread, body: { kind: "user", text, agent } } });
    // Typed text in place of a tap: the question ends, and the text steers the turn.
    for (const { id: call } of waiting.run({ input: { view: view.run({ input: { thread } }) } })) {
      append.run({
        input: {
          thread,
          body: {
            kind: "call.outcome",
            call,
            end: "interrupted",
            result: "The person wrote a message instead.",
          },
        },
      });
    }
    return { kind: "sent" as const, seq };
  },
});

/** The typed way in. With a call that waits, it is that call's result; else it is a submission. */
const act = operation({
  label: "harness.act",
  input: harnessApi["surface.act"].input,
  depends: {
    view: journal.view,
    append: journal.append,
    submit: journal.submit,
    segments,
    actText,
  },
  run: ({ view, append, submit, segments, actText }, { input: { thread, block, act } }) => {
    const { items } = view.run({ input: { thread } });
    const call = items.find((i): i is Asked => i.kind === "call" && i.id === block);
    if (call?.end) return { kind: "used" as const };
    if (call) {
      const body = { kind: "call.outcome" as const, call: block, end: "done" as const };
      append.run({ input: { thread, body: { ...body, result: act } } });
      return { kind: "answered" as const };
    }

    if (items.some((i) => i.kind === "user" && i.act?.block === block)) {
      return { kind: "used" as const };
    }
    const [step, n] = block.split("#");
    const reply = items.find((i): i is Step => i.kind === "step" && i.id === step);
    const shown = segments.run({ input: { text: reply?.text ?? "" } });
    if (!shown.some((each) => each.kind === "spec" && String(each.n) === n)) {
      return { kind: "gone" as const };
    }
    const text = actText.run({ input: act });
    submit.run({ input: { thread, body: { kind: "user", text, act: { block, act } } } });
    return { kind: "sent" as const };
  },
});

/**
 * The harness: the page's three calls, and the orchestration loop, which runs as long as the
 * server. The cmd implements `harnessApi` with its exports.
 */
export const harness = capsule({
  label: "harness",
  config: { agents: agent.all, names: agentName.all },
  exports: { events, send, act },
  hooks: {
    async start({ next, run }) {
      await next();
      void run(pump, {}, { role: "worker", explain: "Runs the threads that have work" });
    },
  },
});
