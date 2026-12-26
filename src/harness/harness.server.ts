import { capsule, channel, operation } from "@tinkered/core";
import { z } from "zod/mini";

import { harnessApi } from "./contract";
import { journal } from "./journal.server";
import {
  beat,
  consumersOnly,
  forget,
  hand,
  known,
  leaseMs,
  leave,
  load,
  save,
  take,
  tell,
  waitMs,
  workToken,
} from "./lease.server";
import { calmMs, endWait, firstMs, mostMs, tries } from "./retry.server";
import { actText, segments } from "./surface";
import type { Asked, Step, View } from "./view";

// The page's calls. The work itself is in `worker.server.ts`.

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
    after: z.optional(z.number()),
  }),
  depends: {
    names: known.all,
    view: journal.view,
    append: journal.append,
    submit: journal.submit,
    stir: journal.stir,
    waiting,
  },
  run: (deps, { input: { thread, text, agent, after }, clock, random }) => {
    const { names, view, append, submit, stir, waiting } = deps;
    if (agent !== undefined && !names.includes(agent)) {
      return { kind: "no-agent" as const, agents: [...names] };
    }

    if (after !== undefined) {
      const at = clock.currentTimeMillis() + after;
      const body = { kind: "timer.set" as const, timer: random.uuid(), at, text, agent };
      const seq = append.run({ input: { thread, body } });
      stir.run();
      return { kind: "sent" as const, seq };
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
 * The harness: the page's four calls, and a consumer's seven. It runs no agent. The cmd implements
 * `harnessApi` and `workApi` with its exports.
 */
export const harness = capsule({
  label: "harness",
  config: { names: known.all, leaseMs, waitMs, workToken, tries, firstMs, mostMs, calmMs },
  exports: { events, send, act, endWait, take, beat, tell, hand, save, load, leave, consumersOnly },
  hooks: {
    async start({ next, run }) {
      await run(forget, {}, { role: "setup", explain: "Frees what the last process held" });
      await next();
    },
  },
});
