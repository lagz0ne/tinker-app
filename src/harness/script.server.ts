import { capsule, operation, tag } from "@tinkered/core";
import { z } from "zod/mini";

import { askShape, type Card } from "./model.server";

// A scripted model and three small tools: the demo and the tests run with no key. A real model
// fills the same slot.

/** The wait between two pieces of text. */
const paceMs = tag<number>({ label: "script.paceMs", default: 12 });

/** A reply with a surface in it, as patches: it grows on the page line by line. */
const shown = `Here are the plans. Pick one, or ask me to **delegate** a check.

\`\`\`spec
{"op":"add","path":"/root","value":"box"}
{"op":"add","path":"/elements/box","value":{"type":"Card","props":{"title":"Plans"},"children":["table"]}}
{"op":"add","path":"/elements/table","value":{"type":"Table","props":{"columns":["Plan","Seats","Price"],"rows":[]},"children":[]}}
{"op":"add","path":"/elements/table/props/rows/-","value":["Free","1 seat","$0"]}
{"op":"add","path":"/elements/table/props/rows/-","value":["Pro","10 seats","$20"]}
{"op":"add","path":"/elements/table/props/rows/-","value":["Team","50 seats","$90"]}
{"op":"add","path":"/elements/box/children/-","value":"Free"}
{"op":"add","path":"/elements/Free","value":{"type":"Button","props":{"label":"Take Free"},"on":{"press":{"action":"choose","params":{"value":"Free"}}},"children":[]}}
{"op":"add","path":"/elements/box/children/-","value":"Pro"}
{"op":"add","path":"/elements/Pro","value":{"type":"Button","props":{"label":"Take Pro"},"on":{"press":{"action":"choose","params":{"value":"Pro"}}},"children":[]}}
{"op":"add","path":"/elements/box/children/-","value":"Team"}
{"op":"add","path":"/elements/Team","value":{"type":"Button","props":{"label":"Take Team"},"on":{"press":{"action":"choose","params":{"value":"Team"}}},"children":[]}}
\`\`\`

The prices are for one month.`;

/** The question before a change: a whole surface, as the input of a call. */
const question = operation({
  label: "script.question",
  input: z.object({ plan: z.string() }),
  run: (_, { input: { plan } }) => ({
    spec: {
      root: "box",
      elements: {
        box: { type: "Card", props: { title: "Change the plan" }, children: ["text", "yes", "no"] },
        text: { type: "Text", props: { text: `Move your account to ${plan}?` }, children: [] },
        yes: {
          type: "Button",
          props: { label: "Approve" },
          on: { press: { action: "approve", params: {} } },
          children: [],
        },
        no: {
          type: "Button",
          props: { label: "Decline" },
          on: { press: { action: "decline", params: {} } },
          children: [],
        },
      },
    },
  }),
});

type Reply = {
  readonly text: string;
  readonly calls?: readonly { name: string; input: unknown }[];
};

/** What the script says after a call. */
const afterCall = operation({
  label: "script.afterCall",
  input: z.object({ end: z.string(), result: z.unknown() }),
  run: (_, { input: { end, result } }): Reply => {
    const text = JSON.stringify(result);
    if (end !== "done") return { text: `That call ended as **${end}**: ${text}` };
    if (text.includes('"decline"')) return { text: "Nothing changed." };
    if (!text.includes('"approve"')) return { text: `The call gave this back: ${text}` };

    return {
      text: "You approved, so I run the change now.",
      calls: [{ name: "plan.change", input: { plan: "Pro" } }],
    };
  },
});

/** What the script says to a person. */
const afterWords = operation({
  label: "script.afterWords",
  input: z.object({ said: z.string() }),
  depends: { question },
  run: ({ question }, { input: { said } }): Reply => {
    const plan = /^I chose: (.+)/.exec(said)?.[1];
    if (plan) {
      const asked = question.run({ input: { plan } });
      return {
        text: `**${plan}** it is. One question first.`,
        calls: [{ name: "ui_ask", input: asked }],
      };
    }
    if (/plan/i.test(said)) return { text: shown };

    if (/delegate/i.test(said)) {
      const agent = /claude/i.test(said) ? "claude-code" : "tinker";
      const input = { agent, task: "Read the usage" };
      return { text: "I give this to the other agent.", calls: [{ name: "delegate", input }] };
    }
    if (/usage/i.test(said)) {
      return { text: "I read the usage.", calls: [{ name: "usage.read", input: {} }] };
    }
    return { text: `You said: ${said}` };
  },
});

const think = operation({
  label: "script.think",
  input: askShape,
  depends: { afterCall, afterWords, paceMs },
  run: async ({ afterCall, afterWords, paceMs }, { input, clock }) => {
    const last = input.messages.at(-1);
    const { text, calls = [] } =
      last?.role === "tool"
        ? afterCall.run({ input: last })
        : afterWords.run({ input: { said: last?.text ?? "" } });
    for (const [piece] of text.matchAll(/\s*\S+/g)) {
      input.say(piece);
      await clock.sleep(paceMs, input.until);
    }
    return { kind: "reply" as const, calls };
  },
});

const readUsage = operation({
  label: "script.readUsage",
  input: z.object({}),
  run: async (_, { clock, signal }) => {
    await clock.sleep(400, signal);
    return { seats: 7, of: 10 };
  },
});

const changePlan = operation({
  label: "script.changePlan",
  input: z.object({ plan: z.string() }),
  run: async (_, { input, clock, signal }) => {
    await clock.sleep(800, signal);
    return { plan: input.plan, changed: true };
  },
});

/** The cards of `readUsage` and `changePlan`, in that order. */
export const scriptCards: readonly Card[] = [
  { name: "usage.read", about: "Reads the seats in use.", input: z.object({}), safe: true },
  {
    name: "plan.change",
    about: "Moves the account to a plan.",
    input: z.object({ plan: z.string() }),
    safe: false,
  },
];

export const script = capsule({
  label: "script",
  config: { paceMs },
  exports: { think, readUsage, changePlan },
});
