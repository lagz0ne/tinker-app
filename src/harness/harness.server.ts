import { capsule, channel, operation } from "@tinkered/core";
import { z } from "zod/mini";

import { type Body, type Event, harnessApi } from "./contract";
import { followShape } from "./hold.server";
import { journal } from "./journal.server";
import {
  beat,
  consumersOnly,
  forget,
  hand,
  here,
  leaseMs,
  leave,
  load,
  save,
  take,
  tell,
  waitMs,
  workToken,
} from "./lease.server";
import { againMs, relay } from "./relay.server";
import { calmMs, endWait, firstMs, mostMs, tries } from "./retry.server";
import { logSlot, queueSlot, timersSlot } from "./slots";
import { add, known } from "./state.server";
import { actText, segments } from "./surface";
import { change, count, idle, lineOf, pollMs, read, view } from "./thread.server";
import type { Asked, Step } from "./view";

// The page's calls. The work itself is in `worker.server.ts`.

/** Gives each line from `after` on, then each new one, until `until`. */
const lines = operation({
  label: "harness.lines",
  input: z.object({
    thread: z.string(),
    after: z.number(),
    line: z.custom<(event: Event) => void>(),
    /** Each line that there is now went out. */
    current: z.custom<() => void>(),
    until: z.instanceof(AbortSignal),
  }),
  depends: { read, lineOf, count, idle, pollMs },
  run: async (deps, { input: { thread, line, current, until, ...from } }) => {
    const { read, lineOf, count, idle, pollMs: ms } = deps;
    const name = lineOf.run({ input: { thread } });
    let { after } = from;
    let told = false;
    while (!until.aborted) {
      const since = count.run({ input: { name } });
      for (const event of await read.run({ input: { thread, after } })) {
        line(event);
        after = event.seq;
      }
      if (!told) current();
      told = true;
      await idle.run({ input: { name, since, ms, until } });
    }
  },
});

/** The way out: the log from `after`, then each new line. */
const events = operation({
  label: "harness.events",
  input: z.object({ thread: z.string(), after: z.number() }),
  depends: { lines, out: channel.required },
  run: ({ lines, out }, { input }) =>
    lines.run({
      input: {
        ...input,
        line: (event) => out.send({ kind: "line", event }),
        current: () => out.send({ kind: "current" }),
        until: out.closed,
      },
    }),
});

/** The `follow` of the consumer inside the server: its copy comes straight from the log. */
const follow = operation({
  label: "harness.followLog",
  input: followShape,
  depends: { lines, view: journal.view, copy: journal.copy },
  run: ({ lines, view, copy }, { input: { thread, current, until } }) =>
    lines.run({
      input: {
        thread,
        after: view.run({ input: { thread } }).seq,
        line: (event) => copy.run({ input: event }),
        current: () => current?.(),
        until,
      },
    }),
});

const send = operation({
  label: "harness.send",
  input: z.object({
    thread: z.string(),
    text: z.string(),
    agent: z.optional(z.string()),
    after: z.optional(z.number()),
  }),
  depends: { names: known.all, change, add },
  run: async (deps, { input: { thread, text, agent, after }, clock, random }) => {
    const { names, change, add } = deps;
    if (agent !== undefined && !names.includes(agent)) {
      return { kind: "no-agent" as const, agents: [...names] };
    }

    const at = clock.currentTimeMillis() + (after ?? 0);
    const words: Body =
      after === undefined
        ? { kind: "user", text, agent }
        : { kind: "timer.set", timer: random.uuid(), at, text, agent };
    const { state, first } = await change.run({
      input: {
        thread,
        rule: (draft) => {
          // Typed text in place of a tap: the question ends, and the text steers the turn.
          const asks = after === undefined ? draft.state.asks : [];
          const ends = asks.map((call): Body => ({
            kind: "call.outcome",
            call,
            end: "interrupted",
            result: "The person wrote a message instead.",
          }));
          return add.run({ input: { draft, bodies: [words, ...ends] } });
        },
      },
    });
    return { kind: "sent" as const, seq: first ?? state.seq };
  },
});

/** Whether a reply of the thread shows this block. */
const isShown = operation({
  label: "harness.isShown",
  input: z.object({ thread: z.string(), block: z.string() }),
  depends: { view, segments },
  run: async ({ view, segments }, { input: { thread, block } }) => {
    const { items } = await view.run({ input: { thread } });
    const [step, n] = block.split("#");
    const reply = items.find((i): i is Step => i.kind === "step" && i.id === step);
    const shown = segments.run({ input: { text: reply?.text ?? "" } });
    return shown.some((each) => each.kind === "spec" && String(each.n) === n);
  },
});

/** Whether a call of the thread had this name. */
const wasAsked = operation({
  label: "harness.wasAsked",
  input: z.object({ thread: z.string(), call: z.string() }),
  depends: { view },
  run: async ({ view }, { input: { thread, call } }) => {
    const { items } = await view.run({ input: { thread } });
    return items.some((i): i is Asked => i.kind === "call" && i.id === call);
  },
});

/** The typed way in. With a call that waits, it is that call's result; else it is a submission. */
const act = operation({
  label: "harness.act",
  input: harnessApi["surface.act"].input,
  depends: { change, add, isShown, wasAsked, actText },
  run: async (deps, { input: { thread, block, act } }) => {
    const { change, add, isShown, wasAsked, actText } = deps;
    const outcome: Body = { kind: "call.outcome", call: block, end: "done", result: act };
    const asked = await change.run({
      input: {
        thread,
        rule: (draft) =>
          draft.state.asks.includes(block)
            ? add.run({ input: { draft, bodies: [outcome] } })
            : undefined,
      },
    });
    if (asked.wrote) return { kind: "answered" as const };
    if (await wasAsked.run({ input: { thread, call: block } })) return { kind: "used" as const };
    if (!(await isShown.run({ input: { thread, block } }))) return { kind: "gone" as const };

    const words: Body = {
      kind: "user",
      text: actText.run({ input: act }),
      act: { block, act },
    };
    const { wrote } = await change.run({
      input: {
        thread,
        rule: (draft) =>
          draft.state.used.includes(block)
            ? undefined
            : add.run({ input: { draft, bodies: [words] } }),
      },
    });
    return wrote ? { kind: "sent" as const } : { kind: "used" as const };
  },
});

/**
 * The harness: the page's four calls, and a consumer's seven. It runs no agent. The cmd fills its
 * three slots, and implements `harnessApi` and `workApi` with its exports.
 */
export const harness = capsule({
  label: "harness",
  config: {
    log: logSlot.required,
    queue: queueSlot.required,
    timers: timersSlot.required,
    names: known.all,
    here,
    leaseMs,
    waitMs,
    pollMs,
    againMs,
    workToken,
    tries,
    firstMs,
    mostMs,
    calmMs,
  },
  exports: {
    events,
    send,
    act,
    endWait,
    take,
    beat,
    tell,
    hand,
    save,
    load,
    leave,
    consumersOnly,
    follow,
    read,
    view,
  },
  hooks: {
    async start({ next, run }) {
      await run(forget, {}, { role: "setup", explain: "Frees what the last process held" });
      await next();
      void run(relay, {}, { role: "worker", explain: "Sends jobs from the log, rings alarms" });
    },
  },
});
