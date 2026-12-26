import { expect, test } from "vite-plus/test";

import { harnessApi } from "@/harness/contract";

import { boot, bootClaude, call, count, over, say, until, wrote } from "./support/harness";

// The real server command as a process, killed with SIGKILL at the worst moments, then started
// again on the same log.

test("killed while the model writes: the step runs again, and the page misses no line", async () => {
  const live = await boot();
  await say(live, "Show me the plans");
  await until(() => wrote(live) > 30);
  await live.crash();
  await until(() => over(live));

  expect(await count(live, "turn.open")).toBe(1);
  expect(await count(live, "step.intent")).toBe(2);
  expect(live.view.items.filter((i) => i.kind === "step")).toHaveLength(1);
  expect(live.view.items.at(-1)).toMatchObject({ text: expect.stringMatching(/one month\.$/) });
}, 60_000);

test("killed in a safe tool: the tool runs again; the finished model call does not", async () => {
  const live = await boot();
  await say(live, "Read the usage");
  await until(() => call(live, "usage.read") !== undefined);
  await live.crash();
  await until(() => over(live));

  expect(call(live, "usage.read")).toMatchObject({ end: "done", result: { seats: 7, of: 10 } });
  expect(await count(live, "step.intent")).toBe(2);
  expect(await count(live, "call.intent")).toBe(1);
}, 60_000);

test("killed with nothing to do: the page knows that its link is back, with no new line", async () => {
  const live = await boot({ HARNESS_HERE: "no" });
  await say(live, "Hi");
  await until(() => live.view.seq === 1);
  await live.crash();

  expect(live.view.seq).toBe(1);
}, 60_000);

test("killed on an open question, then in an unsafe tool: the tap still answers, the tool is not run again", async () => {
  const live = await boot();
  await say(live, "I chose: Pro");
  await until(() => call(live, "ui_ask") !== undefined);
  await live.crash();
  const block = call(live, "ui_ask")?.id ?? "";
  const act = { action: "approve" as const, params: {} };
  const tap = { input: { thread: "t", block, act } };
  expect(await live.tab.run(harnessApi["surface.act"], tap)).toEqual({ kind: "answered" });
  await until(() => call(live, "plan.change") !== undefined);
  expect(call(live, "ui_ask")).toMatchObject({ end: "done", result: act });

  await live.crash();
  await until(() => over(live));
  expect(call(live, "plan.change")).toMatchObject({ end: "interrupted" });
  expect(live.view.items.at(-1)).toMatchObject({ text: expect.stringContaining("interrupted") });
  expect(await count(live, "turn.open")).toBe(1);
}, 60_000);

test("Claude Code asks: the tap is its tool's typed result, with no text turn", async () => {
  const { api, live } = await bootClaude();
  await say(live, "Deploy it", "claude-code");
  await until(() => call(live, "ui_ask") !== undefined);
  const block = call(live, "ui_ask")?.id ?? "";
  const act = { action: "approve" as const, params: { note: "Friday is fine" } };
  const tap = { input: { thread: "t", block, act } };
  expect(await live.tab.run(harnessApi["surface.act"], tap)).toEqual({ kind: "answered" });
  await until(() => over(live));

  expect(live.view.turn).toMatchObject({ agent: "claude-code", end: "done" });
  expect(await count(live, "user")).toBe(1);
  const last = JSON.stringify(api.requests.at(-1)?.messages.findLast((m) => m.role === "user"));
  expect(last).toContain("tool_result");
  expect(last).toContain("Friday is fine");
}, 60_000);

test("killed in a Claude Code turn: the next start resumes its session", async () => {
  const { api, live } = await bootClaude();
  await say(live, "Count to two hundred", "claude-code");
  await until(() => wrote(live) > 30);
  await live.crash();
  await until(() => over(live));

  expect(live.view.turn).toMatchObject({ end: "done" });
  expect(live.view.items.filter((i) => i.kind === "step")).toHaveLength(1);
  expect(live.view.items.at(-1)).toMatchObject({ text: "I went on." });
  expect(await count(live, "turn.open")).toBe(1);
  expect(JSON.stringify(api.requests.at(-1)?.messages)).toContain("Count to two hundred");
}, 60_000);

test("words for a busy Claude Code go to the same program, in the same turn", async () => {
  const { live } = await bootClaude();
  await say(live, "Count to two hundred", "claude-code");
  await until(() => wrote(live) > 30);
  await say(live, "One more thing");
  await until(() => over(live));

  expect(await count(live, "turn.open")).toBe(1);
  expect(live.view.items.at(-1)).toMatchObject({ text: "I also did the one more thing." });
}, 60_000);
