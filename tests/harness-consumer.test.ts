import { expect, test } from "vite-plus/test";

import { harnessApi } from "@/harness/contract";

import {
  boot,
  bootClaude,
  call,
  count,
  type Live,
  over,
  say,
  until,
  wrote,
} from "./support/harness";

// Consumers as processes of their own. The server runs no agent here: it keeps the log and the
// leases. A consumer dies, freezes and wakes up late; the server dies under a consumer.

const outside = { HARNESS_HERE: "no", HARNESS_TOKEN: "local-token" };
const short = { ...outside, HARNESS_LEASE_MS: "1500" };

/** Who took the thread, in order, with the number of each lease. */
const takers = async (live: Live) =>
  (await live.log()).flatMap(({ body }) =>
    body.kind === "taken" ? [`${body.consumer} ${body.lease}`] : [],
  );

const text = (live: Live) => {
  const last = live.view.items.at(-1);
  return last?.kind === "step" ? last.text : "";
};

test("a consumer outside runs the turn, and a child agent's; the server runs none", async () => {
  const live = await boot(outside);
  await say(live, "Please delegate it");
  await Bun.sleep(300);
  expect(await takers(live)).toEqual([]);

  await live.consumer("a");
  await until(() => over(live));
  expect(call(live, "delegate")).toMatchObject({
    end: "done",
    result: 'The call gave this back: {"seats":7,"of":10}',
  });
  expect(await takers(live)).toEqual(["a 1"]);
}, 60_000);

test("a consumer is killed while the model writes: another goes on with the turn", async () => {
  const live = await boot(short);
  const first = await live.consumer("a");
  await say(live, "Show me the plans");
  await until(() => wrote(live) > 30);
  first.kill("SIGKILL");
  await live.consumer("b");
  await until(() => over(live));

  expect(await takers(live)).toEqual(["a 1", "b 2"]);
  expect(await count(live, "turn.open")).toBe(1);
  expect(await count(live, "step.intent")).toBe(2);
  expect(text(live)).toMatch(/one month\.$/);
}, 60_000);

test("a consumer freezes in an unsafe tool and wakes up late: it can write nothing", async () => {
  const live = await boot(short);
  const first = await live.consumer("a");
  await say(live, "I chose: Pro");
  await until(() => call(live, "ui_ask") !== undefined);
  const block = call(live, "ui_ask")?.id ?? "";
  const act = { action: "approve" as const, params: {} };
  await live.tab.run(harnessApi["surface.act"], { input: { thread: "t", block, act } });
  await until(() => call(live, "plan.change") !== undefined);
  first.kill("SIGSTOP");
  const second = await live.consumer("b");
  await until(() => over(live));
  expect(call(live, "plan.change")).toMatchObject({ end: "interrupted" });

  const before = await live.log();
  first.kill("SIGCONT");
  await Bun.sleep(1500);
  expect(await live.log()).toEqual(before);
  expect(await takers(live)).toEqual(["a 1", "b 2"]);

  // It is healthy again: with the other one gone, it takes the next turn.
  second.kill("SIGKILL");
  await say(live, "Read the usage");
  await until(() => call(live, "usage.read") !== undefined && over(live));
  expect((await takers(live)).at(-1)).toMatch(/^a /);
}, 60_000);

test("the server is killed under a consumer: the turn goes on, and no line is lost", async () => {
  const live = await boot(outside);
  await live.consumer("a");
  const words = Array.from({ length: 200 }, (_, n) => `w${n}`).join(" ");
  await say(live, words);
  await until(() => wrote(live) > 100);
  await live.crash();
  await until(() => over(live));

  expect(text(live)).toBe(`You said: ${words}`);
  expect(await takers(live)).toEqual(["a 1"]);
  expect(await count(live, "step.intent")).toBe(1);
}, 60_000);

test("a consumer dies before Claude Code said a word: the next one gets the person's words", async () => {
  const { api, live } = await bootClaude(short);
  const first = await live.consumer("a");
  await say(live, "Count to two hundred", "claude-code");
  await until(() => live.view.turn !== undefined);
  first.kill("SIGKILL");
  await live.consumer("b");
  await until(() => over(live));

  expect(live.view.turn).toMatchObject({ end: "done" });
  expect(text(live)).toMatch(/ 199$/);
  expect(JSON.stringify(api.requests.at(-1)?.messages)).toContain("Count to two hundred");
}, 60_000);

test("Claude Code runs in a consumer, and its question comes back typed", async () => {
  const { live } = await bootClaude(outside);
  await live.consumer("a");
  await say(live, "Deploy it", "claude-code");
  await until(() => call(live, "ui_ask") !== undefined);
  const block = call(live, "ui_ask")?.id ?? "";
  const act = { action: "approve" as const, params: { note: "Friday is fine" } };
  const tap = { input: { thread: "t", block, act } };
  expect(await live.tab.run(harnessApi["surface.act"], tap)).toEqual({ kind: "answered" });
  await until(() => over(live));

  expect(live.view.turn).toMatchObject({ agent: "claude-code", end: "done" });
  expect(text(live)).toContain("Friday is fine");
}, 60_000);

test("a consumer dies in a Claude Code turn: another, with none of its files, goes on", async () => {
  const { api, live } = await bootClaude(short);
  const first = await live.consumer("a");
  await say(live, "Count to two hundred", "claude-code");
  await until(() => wrote(live) > 30);
  first.kill("SIGKILL");
  await live.consumer("b");
  await until(() => over(live));

  expect(live.view.turn).toMatchObject({ end: "done" });
  expect(live.view.holder).toBe("b");
  expect(text(live)).toBe("I went on.");
  expect(await count(live, "turn.open")).toBe(1);
  // The model saw the words of the first try, once.
  const asked = JSON.stringify(api.requests.at(-1)?.messages);
  expect(asked.split("Count to two hundred")).toHaveLength(2);
  // The consumer has no key: the server put its own on each call.
  expect([...api.keys]).toEqual(["local-script"]);
}, 60_000);

test("large results of a tool: the turn goes on, and the log says what it does not show", async () => {
  const stub = `${process.cwd()}/tests/support/claude-stub.ts`;
  const live = await boot({ ...outside, HARNESS_CLAUDE: stub });
  await live.consumer("a");
  await say(live, "Read large files", "claude-code");
  await until(() => over(live));

  expect(live.view.turn).toMatchObject({ end: "done" });
  const results = live.view.items.flatMap((i) => (i.kind === "call" ? [String(i.result)] : []));
  expect(results[0]).toBe("1500002 characters: too large to show.");
  expect(results.slice(1).map((each) => each.length)).toEqual(Array(20).fill(90_000));
  expect(await takers(live)).toEqual(["a 1"]);
}, 60_000);

test("an overloaded API: the turn waits on the server, also when the server is killed", async () => {
  const { api, live } = await bootClaude({
    ...outside,
    HARNESS_RETRY_MS: "8000",
    CLAUDE_CODE_MAX_RETRIES: "0",
  });
  api.full.on = true;
  await live.consumer("a");
  await say(live, "Hello", "claude-code");
  await until(() => live.view.turn?.wait !== undefined);
  expect(live.view.turn?.note).toMatch(/^API Error: 529 Overloaded/);
  const at = live.view.turn?.wait?.at ?? 0;

  await live.crash();
  api.full.on = false;
  expect(live.view.turn?.wait).toMatchObject({ at, tries: 1 });
  await until(() => over(live));
  expect(live.view.turn).toMatchObject({ end: "done" });
  // The model got the same session, with the words in it once.
  expect(text(live)).toBe("I went on.");
  expect(JSON.stringify(api.requests.at(-1)?.messages).split("Hello")).toHaveLength(2);
  expect(live.view.items.filter((i) => i.kind === "user")).toHaveLength(1);
  const lines = await live.log();
  const again = lines.findLast(({ body }) => body.kind === "taken");
  expect(again?.at).toBeGreaterThanOrEqual(at);
}, 60_000);

test("a turn that ends each consumer: the server stops it, and the last consumer lives", async () => {
  const live = await boot({ ...short, HARNESS_TRIES: "2" });
  await say(live, "I chose: Pro");
  for (const name of ["a", "b"]) {
    const child = await live.consumer(name);
    await until(() => live.view.holder === name && call(live, "ui_ask") !== undefined);
    child.kill("SIGKILL");
    await child.exited;
  }
  await live.consumer("c");
  await until(() => over(live));

  expect(live.view.turn).toMatchObject({
    end: "failed",
    note: "The consumer b stopped in the turn. It failed 2 times.",
  });
  expect(await takers(live)).toEqual(["a 1", "b 2"]);
}, 60_000);
