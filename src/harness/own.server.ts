import { capsule, operation, tag } from "@tinkered/core";
import { z } from "zod/mini";

import { type Ended, turnShape } from "./agent.server";
import { ask, askInput } from "./ask.server";
import { askName, type Call } from "./contract";
import { journal } from "./journal.server";
import { type Card, type Message, model, tool, toolCard } from "./model.server";
import type { Asked, Step, View } from "./view";
import { worker } from "./worker.server";

// Our own agent. Its loop keeps no state: each round reads the log and does the next thing. So a
// restart and a normal round are the same code.

/** The most model calls in one turn. */
const maxSteps = tag<number>({ label: "own.maxSteps", default: 20 });

const delegateInput = z.object({ agent: z.string(), task: z.string() });

/** The two tools that the harness runs itself. */
const builtIn: readonly Card[] = [
  {
    name: askName,
    about: "Shows a surface to the person and waits. The result is the action they took.",
    input: askInput,
    safe: true,
  },
  {
    name: "delegate",
    about: "Gives a task to another agent and waits. The result is its last reply.",
    input: delegateInput,
    safe: true,
  },
];

/** The next thing a turn must do, read from the log. */
const plan = operation({
  label: "own.plan",
  input: z.object({ view: z.custom<View>(), turn: z.string() }),
  run: (_, { input: { view, turn } }) => {
    const steps = view.items.filter((i): i is Step => i.kind === "step" && i.turn === turn);
    const last = steps.at(-1);
    if (!last) return { kind: "model" as const, step: `${turn}.1`, count: 0 };
    // A crash cut the model: the same step again.
    if (!last.calls) return { kind: "model" as const, step: last.id, count: steps.length - 1 };

    const ended = new Set(view.items.filter((i) => i.kind === "call" && i.end).map((i) => i.id));
    const open = last.calls.filter((call) => !ended.has(call.call));
    if (open.length) return { kind: "calls" as const, calls: open };

    const said = view.items.findLast((i) => i.kind === "user")?.seq ?? 0;
    // A submission that came after the last model call steers the turn.
    if (last.calls.length || said > last.seq) {
      return { kind: "model" as const, step: `${turn}.${steps.length + 1}`, count: steps.length };
    }
    return { kind: "end" as const, through: said };
  },
});

/** The log as a model reads it: each call's result comes right after the reply that made it. */
const messages = operation({
  label: "own.messages",
  input: z.object({ view: z.custom<View>() }),
  run: (_, { input: { view } }): readonly Message[] => {
    const asked = new Map(
      view.items.filter((i): i is Asked => i.kind === "call").map((i) => [i.id, i]),
    );
    return view.items.flatMap((item): Message[] => {
      if (item.kind === "user") return [{ role: "user", text: item.text }];
      if (item.kind === "call" || !item.calls) return [];
      const results = item.calls.flatMap((call): Message[] => {
        const { end, result } = asked.get(call.call) ?? {};
        return end ? [{ role: "tool", call: call.call, end, result }] : [];
      });
      return [{ role: "assistant", text: item.text, calls: item.calls }, ...results];
    });
  },
});

/** The agent call loop: a child thread with a log of its own, so it also outlives a crash. */
const delegate = operation({
  label: "own.delegate",
  input: z.object({ child: z.string(), until: z.instanceof(AbortSignal) }),
  depends: { view: journal.view, grown: journal.grown, follow: worker.followThread },
  run: async ({ view, grown, follow }, { input: { child, until } }) => {
    const over = new AbortController();
    const following = follow.run({
      input: { thread: child, until: AbortSignal.any([until, over.signal]) },
    });
    while (!until.aborted) {
      const now = view.run({ input: { thread: child } });
      if (now.turn?.end) {
        over.abort();
        await following;
        const reply = now.items.findLast((i): i is Step => i.kind === "step")?.text ?? "";
        return { kind: "ended" as const, end: now.turn.end, reply, note: now.turn.note };
      }
      await grown.run({ input: { thread: child, after: now.seq, until } });
    }
    await following;
    return { kind: "stopped" as const };
  },
});

const callInput = z.object({
  thread: z.string(),
  call: z.custom<Call>(),
  /** The log has its intent, and no outcome: the last process died in it. */
  cut: z.boolean(),
  until: z.instanceof(AbortSignal),
});

type Outcome = { readonly end: "done" | "failed" | "interrupted"; readonly result: unknown };

/** One call of a tool from the cmd. After a crash only a safe tool runs again. */
const useTool = operation({
  label: "own.useTool",
  input: callInput,
  depends: { tools: tool.all, cards: toolCard.all },
  run: async ({ tools, cards }, { input: { call, cut }, log }): Promise<Outcome> => {
    const at = cards.findIndex((card) => card.name === call.name);
    const found = tools[at];
    if (!found) return { end: "failed", result: `There is no tool ${call.name}.` };
    if (cut && !cards[at]?.safe) {
      const result =
        "The server stopped while this ran. It may have run. Check before you do it again.";
      return { end: "interrupted", result };
    }

    const got = await found.settle({ rawInput: call.input });
    if (got.status === "success") return { end: "done", result: got.value ?? null };
    const why = String(got.status === "failed" ? got.error : got.reason);
    log.warn("own.useTool failed", { tool: call.name, error: why });
    return { end: "failed", result: why };
  },
});

/** One call for another agent. */
const useAgent = operation({
  label: "own.useAgent",
  input: callInput,
  depends: { handOver: worker.handOver, delegate },
  run: async (
    { handOver, delegate },
    { input: { thread, call, until } },
  ): Promise<Outcome | undefined> => {
    const task = delegateInput.safeParse(call.input);
    if (!task.success) return { end: "failed", result: task.error.message };

    const handed = await handOver.run({ input: { thread, call: call.call, ...task.data } });
    if (handed.kind === "no-agent") return { end: "failed", result: "There is no such agent." };

    const got = await delegate.run({ input: { child: handed.thread, until } });
    if (got.kind === "stopped") return undefined;
    return { end: got.end === "done" ? "done" : "failed", result: got.note ?? got.reply };
  },
});

/** One tool call: work, then its outcome. A stop leaves the call open for the next start. */
const work = operation({
  label: "own.work",
  input: callInput,
  depends: { useTool, useAgent, write: worker.write },
  run: async ({ useTool, useAgent, write }, { input }) => {
    const { thread, call, until } = input;
    const use = call.name === "delegate" ? useAgent : useTool;
    const got = await use.run({ input });
    if (!got || (until.aborted && got.end === "failed")) return;

    await write.run({ input: { thread, line: { kind: "call.outcome", call: call.call, ...got } } });
  },
});

/** Runs one reply's calls together. The turn goes on when each has an outcome. */
const calls = operation({
  label: "own.calls",
  input: z.object({
    thread: z.string(),
    turn: z.string(),
    calls: z.custom<readonly Call[]>(),
    view: z.custom<View>(),
    until: z.instanceof(AbortSignal),
  }),
  depends: { write: worker.write, ask, work },
  run: async ({ write, ask, work }, { input: { thread, turn, calls, view, until } }) => {
    await Promise.all(
      calls.map(async (call) => {
        const cut = view.items.some((item) => item.id === call.call);
        if (call.name === askName) {
          return ask.run({ input: { thread, turn, call, open: cut, until } });
        }

        if (!cut) {
          await write.run({ input: { thread, line: { kind: "call.intent", turn, ...call } } });
        }
        return work.run({ input: { thread, call, cut, until } });
      }),
    );
  },
});

/** One model call: its text goes to the log as it comes. */
const think = operation({
  label: "own.think",
  input: z.object({
    thread: z.string(),
    turn: z.string(),
    step: z.string(),
    until: z.instanceof(AbortSignal),
  }),
  depends: {
    model,
    cards: toolCard.all,
    write: worker.write,
    say: worker.say,
    view: journal.view,
    messages,
  },
  run: async (deps, { input: { thread, turn, step, until } }) => {
    const { model, cards, write, say, view, messages } = deps;
    await write.run({ input: { thread, line: { kind: "step.intent", turn, step } } });
    const reply = await model.run({
      input: {
        messages: messages.run({ input: { view: view.run({ input: { thread } }) } }),
        cards: [...builtIn, ...cards],
        say: (text) => say.run({ input: { thread, line: { kind: "text", step, text } } }),
        until,
      },
    });
    // The step stays with no outcome: the next try makes it again.
    if (reply.kind === "again") return reply;

    const calls = reply.calls.map((call, at) => ({ ...call, call: `${step}/${at}` }));
    await write.run({ input: { thread, line: { kind: "step.outcome", step, calls } } });
    return undefined;
  },
});

/** The loop: model, calls, model, until a reply makes no call. */
const turn = operation({
  label: "own.turn",
  input: turnShape,
  depends: { maxSteps, view: journal.view, plan, think, calls },
  run: async (deps, { input: { thread, turn, until } }): Promise<Ended> => {
    while (!until.aborted) {
      const view = deps.view.run({ input: { thread } });
      const next = deps.plan.run({ input: { view, turn } });
      if (next.kind === "end") return { kind: "done", through: next.through };

      if (next.kind === "calls") {
        await deps.calls.run({ input: { thread, turn, calls: next.calls, view, until } });
        continue;
      }

      if (next.count >= deps.maxSteps) {
        return { kind: "failed", through: view.seq, note: `It took ${next.count} steps.` };
      }
      const again = await deps.think.run({ input: { thread, turn, step: next.step, until } });
      if (again) return again;
    }
    return { kind: "stopped" };
  },
});

export const ownAgent = capsule({
  label: "own",
  config: { model: model.required, tools: tool.all, cards: toolCard.all, maxSteps },
  exports: { turn },
});
