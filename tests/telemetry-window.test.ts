import { createScope, operation } from "@tinkered/core";
import type { Scope } from "@tinkered/core";
import { makeTestClock, makeTestRandom } from "@tinkered/core/testing";
import { beforeEach, expect, test } from "vite-plus/test";
import { z } from "zod/mini";

import { httpBackend } from "~/components/http";
import { exportHealth, telemetry as tab } from "~/components/telemetry";
import { telemetry } from "~/components/telemetry/index.server";
import { pageHide } from "~/components/telemetry/settings";

/** One POST: the records in its body, and the answer the test gives it. */
type Post = {
  path: string;
  traces: { spanId: string; name: string }[];
  logs: { msg: string; spanId?: string }[];
  answer(status: number): void;
};

/** Each POST a sink made, in order. */
const posts: Post[] = [];

/** The status each new POST gets at once; `held` keeps it waiting until the test answers. */
let reply: number | "held";

/** The page hide the tab's queue listens to: a test fires it. */
let fire: () => void;

/** The console a tab shows its records on. */
const shown: unknown[] = [];

/**
 * The storage: a tab's route, or a collector's OTLP traces and logs. A held POST fails when its
 * signal aborts, as `fetch` does.
 */
const storage = httpBackend(async (input, init) => {
  const path = new URL(input instanceof Request ? input.url : input, "http://tab.test").pathname;
  const body = await new Response(init?.body).text();
  const traces =
    path === "/traces"
      ? JSON.parse(body).resourceSpans.flatMap(
          (group: { scopeSpans: { spans: Post["traces"] }[] }) =>
            group.scopeSpans.flatMap((scope) => scope.spans),
        )
      : [];
  const records =
    path === "/logs"
      ? { traces, logs: body.split("\n").map((line) => JSON.parse(line)) }
      : path === "/traces"
        ? { traces, logs: [] }
        : JSON.parse(body);

  return new Promise<Response>((resolve, reject) => {
    const answer = (status: number) => resolve(new Response(null, { status }));
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    posts.push({ path, ...records, answer });
    if (reply !== "held") answer(reply);
  });
});

/** `spans` is on (`telemetry.logSpans`): only then does a tab write a span to its console (d8). */
const tabSink = tab.browser({
  service: "tab",
  console: { info: (value: unknown) => shown.push(value), warn: () => {}, error: () => {} },
  spans: true,
  hide: (listener: () => void) => {
    fire = listener;
  },
});

const serverSink = telemetry.server({
  service: "server",
  tracesUrl: new URL("http://collector.test/traces"),
  logsUrl: new URL("http://collector.test/logs"),
});

const step = operation({
  label: "test.step",
  input: z.int(),
  run: (_deps, ctx) => ctx.input + 1,
});

/** A log line of 2048 characters: fifteen of them pass the tab's 32,000-byte batch. */
const loud = operation({
  label: "test.loud",
  input: z.int(),
  run: (_deps, ctx) => {
    ctx.log("y".repeat(2048));
    return ctx.input;
  },
});

const noted = operation({
  label: "test.noted",
  input: z.int(),
  run: (_deps, ctx) => {
    ctx.log("app line");
    return ctx.input;
  },
});

/** A root with this sink, the fake storage and a test clock: no wait ends until a test says. */
const open = async (sink = tabSink) => {
  const clock = makeTestClock();
  const app = await createScope({
    clock,
    random: makeTestRandom({ seed: 136 }),
    tags: [storage],
    capsules: [sink],
  }).ready;
  return { app, clock };
};

/** Runs `count` operations, each one span, then lets queued work run until it waits. */
const spans = async (app: Scope.Handle, count: number, op = step) => {
  for (let index = 0; index < count; index++) app.run(op, { input: index });
  await new Promise((resolve) => setImmediate(resolve));
};

/** The number of records in each POST, in order. */
const sizes = () => posts.map((post) => post.traces.length + post.logs.length);

beforeEach(() => {
  posts.length = shown.length = 0;
  reply = 202;
  fire = () => {};
});

test("tab: a burst under 64 records makes no request at 2000 ms nor at 4999 ms, and one at 5000 ms (ADR 0206 d1)", async () => {
  const { app, clock } = await open();

  await spans(app, 10);
  clock.advance(2000);
  await spans(app, 0);
  const at2000 = sizes();
  clock.advance(2999);
  await spans(app, 0);
  const at4999 = sizes();
  clock.advance(1);
  await spans(app, 0);

  expect({ at2000, at4999, at5000: sizes() }).toEqual({ at2000: [], at4999: [], at5000: [10] });
  await app.close();
});

test("tab: 80 records send 64 at once, and the other 16 wait for the timer (ADR 0206 d2)", async () => {
  const { app, clock } = await open();

  await spans(app, 80);
  const atOnce = sizes();
  clock.advance(4999);
  await spans(app, 0);
  const at4999 = sizes();
  clock.advance(1);
  await spans(app, 0);

  expect({ atOnce, at4999, at5000: sizes() }).toEqual({
    atOnce: [64],
    at4999: [64],
    at5000: [64, 16],
  });
  await app.close();
});

test("tab: a backlog of 200 records sends its three full batches one by one as each is answered, and the 8 left wait for the timer (ADR 0206 d2)", async () => {
  reply = "held";
  const { app, clock } = await open();

  await spans(app, 200);
  const first = sizes();
  posts[0]?.answer(202);
  await spans(app, 0);
  const second = sizes();
  posts[1]?.answer(202);
  await spans(app, 0);
  posts[2]?.answer(202);
  await spans(app, 0);
  const answered = sizes();
  reply = 202;
  clock.advance(5000);
  await spans(app, 0);

  expect({ first, second, answered, timer: sizes() }).toEqual({
    first: [64],
    second: [64, 64],
    answered: [64, 64, 64],
    timer: [64, 64, 64, 8],
  });
  await app.close();
});

test("tab: 32,000 bytes in fewer than 64 records is a full batch: one request at once, the rest at the timer (ADR 0206 d2)", async () => {
  const { app, clock } = await open();

  await spans(app, 15, loud);
  const atOnce = posts.length;
  clock.advance(4999);
  await spans(app, 0);
  const at4999 = posts.length;
  clock.advance(1);
  await spans(app, 0);

  expect({
    atOnce,
    at4999,
    at5000: posts.length,
    records: sizes().reduce((a, b) => a + b),
  }).toEqual({ atOnce: 1, at4999: 1, at5000: 2, records: 30 });
  await app.close();
});

test("tab: a hide with 200 records queued and no answer starts exactly two requests at once, with no record in both (ADR 0206 d3)", async () => {
  reply = "held";
  const { app } = await open();

  for (let index = 0; index < 200; index++) app.run(step, { input: index });
  fire();
  await spans(app, 0);

  const ids = posts.flatMap((post) => post.traces.map((span) => span.spanId));
  expect({ sizes: sizes(), distinct: new Set(ids).size }).toEqual({
    sizes: [64, 64],
    distinct: 128,
  });
  for (const post of posts) post.answer(202);
  reply = 202;
  await app.close();
});

test("tab: a hide while one send waits for its answer starts one more at once (ADR 0206 d3)", async () => {
  reply = "held";
  const { app, clock } = await open();
  await spans(app, 10);
  clock.advance(5000);
  await spans(app, 0);

  await spans(app, 5);
  fire();
  await spans(app, 0);

  expect(sizes()).toEqual([10, 5]);
  for (const post of posts) post.answer(202);
  reply = 202;
  await app.close();
});

test("tab: a second hide starts no third request; once both are answered the rest follows with no time passed (ADR 0206 d4)", async () => {
  reply = "held";
  const { app } = await open();
  await spans(app, 200);
  fire();
  await spans(app, 0);

  fire();
  await spans(app, 0);
  const twice = sizes();
  reply = 202;
  for (const post of posts) post.answer(202);
  await spans(app, 0);

  const ids = posts.flatMap((post) => post.traces.map((span) => span.spanId));
  expect({ twice, sent: ids.length, distinct: new Set(ids).size }).toEqual({
    twice: [64, 64],
    sent: 200,
    distinct: 200,
  });
  await app.close();
});

test("tab: two hides in a row send a short queue once, and the timer still runs after them (ADR 0206 d4)", async () => {
  const { app, clock } = await open();
  await spans(app, 10);

  fire();
  fire();
  await spans(app, 0);
  const hidden = sizes();
  await spans(app, 3);
  clock.advance(5000);
  await spans(app, 0);

  expect({ hidden, timer: sizes() }).toEqual({ hidden: [10], timer: [10, 3] });
  await app.close();
});

test("tab: a hide on an empty queue sends nothing; the next timer tick and the next full batch behave as before it (ADR 0206 d4)", async () => {
  const { app, clock } = await open();

  fire();
  await spans(app, 10);
  clock.advance(4999);
  await spans(app, 0);
  const at4999 = sizes();
  clock.advance(1);
  await spans(app, 0);
  await spans(app, 80);

  expect({ at4999, after: sizes() }).toEqual({ at4999: [], after: [10, 64] });
  await app.close();
});

test("tab: a hide sends what it holds then; records queued after it wait for the timer, and a later hide sends them (ADR 0206 d3, d4)", async () => {
  reply = "held";
  const { app, clock } = await open();
  await spans(app, 192);

  fire();
  await spans(app, 10);
  for (const post of posts) post.answer(202);
  await spans(app, 10);
  for (const post of posts) post.answer(202);
  await spans(app, 0);
  const hidden = sizes();
  reply = 202;
  clock.advance(4999);
  await spans(app, 0);
  const at4999 = sizes().length;
  clock.advance(1);
  await spans(app, 0);
  await spans(app, 10);
  fire();
  await spans(app, 0);

  expect({ hidden, at4999, after: sizes().slice(3) }).toEqual({
    hidden: [64, 64, 64],
    at4999: 3,
    after: [20, 10],
  });
  await app.close();
});

test("tab: with a hide's second request out and the first loop ended, one new span starts no request; 64 untaken records do (ADR 0206 d2)", async () => {
  reply = "held";
  const { app } = await open();
  await spans(app, 200);
  fire();
  await spans(app, 0);
  posts[0]?.answer(202);
  await spans(app, 0);
  posts[2]?.answer(202);
  await spans(app, 0);

  await spans(app, 1);
  const oneSpan = sizes();
  await spans(app, 55);

  expect({ oneSpan, full: sizes() }).toEqual({
    oneSpan: [64, 64, 64],
    full: [64, 64, 64, 64],
  });
  reply = 202;
  for (const post of posts) post.answer(202);
  await app.close();
});

test("tab: after a hide, a 503 on one request and a 202 on the other start nothing until the wait ends, and the next wait is twice as long (ADR 0206 d7)", async () => {
  reply = "held";
  const { app, clock } = await open();
  await spans(app, 200);
  fire();
  await spans(app, 0);

  posts[0]?.answer(503);
  await spans(app, 0);
  posts[1]?.answer(202);
  await spans(app, 0);
  const answered = posts.length;
  reply = 503;
  clock.advance(499);
  await spans(app, 1);
  const at499 = posts.length;
  clock.advance(501);
  await spans(app, 1);
  const at1000 = posts.length;
  clock.advance(999);
  await spans(app, 1);
  const at1999 = posts.length;
  clock.advance(1001);
  await spans(app, 1);

  expect({ answered, at499, at1000, at1999, at3000: posts.length }).toEqual({
    answered: 2,
    at499: 2,
    at1000: 3,
    at1999: 3,
    at3000: 4,
  });
  await app.close();
});

test("with no document the default page hide does nothing, and a tab with no hide opens, sends what it holds at close, and closes (ADR 0206 d6)", async () => {
  const app = createScope();
  const calls: string[] = [];
  app.resolve(pageHide)(() => calls.push("hide"), new AbortController().signal);
  await app.close();
  const plain = await createScope({
    clock: makeTestClock(),
    tags: [storage],
    capsules: [tab.browser({ service: "tab" })],
  }).ready;

  await spans(plain, 3);
  await plain.close();

  expect({ calls, sizes: sizes() }).toEqual({ calls: [], sizes: [3] });
});

test("tab: a hide during a retry's wait sends nothing; close during that wait still makes its last try (ADR 0206 d7)", async () => {
  reply = 503;
  const { app, clock } = await open();
  await spans(app, 10);
  clock.advance(5000);
  await spans(app, 0);

  fire();
  await spans(app, 0);
  const hidden = sizes();
  await app.close();

  expect({ hidden, closed: sizes() }).toEqual({ hidden: [10], closed: [10, 10] });
});

test("tab: one span then a hide sends one request of one trace record and no core.span line; the console still shows the line, and an app line still goes out (ADR 0206 d8)", async () => {
  const { app } = await open();

  await spans(app, 1);
  fire();
  await spans(app, 0);
  const spanOnly = posts.map((post) => ({ traces: post.traces.length, logs: post.logs.length }));
  await spans(app, 1, noted);
  fire();
  await spans(app, 0);

  expect({
    spanOnly,
    consoleLine: shown.some((value) => Object(value).msg === "core.span"),
    appLines: posts.flatMap((post) => post.logs.map((line) => line.msg)),
  }).toEqual({ spanOnly: [{ traces: 1, logs: 0 }], consoleLine: true, appLines: ["app line"] });
  await app.close();
});

test("server: each span still queues its core.span line, a send leaves at 1000 ms, and after a full batch the rest leaves at once (ADR 0206 d9)", async () => {
  const { app, clock } = await open(serverSink);

  await spans(app, 5);
  clock.advance(999);
  await spans(app, 0);
  const at999 = posts.length;
  clock.advance(1);
  await spans(app, 0);
  const at1000 = sizes();
  await spans(app, 40);

  expect({
    at999,
    at1000,
    after: sizes().slice(2),
    lines: posts.flatMap((post) => post.logs).filter((line) => line.msg === "core.span").length,
  }).toEqual({ at999: 0, at1000: [5, 5], after: [32, 32, 8, 8], lines: 45 });
  await app.close();
});

test("tab: a close after a hide waits for the two requests the hide started, and the rest goes once they are answered (ADR 0206 d3)", async () => {
  reply = "held";
  const { app } = await open();
  await spans(app, 200);
  fire();
  await spans(app, 0);
  let closed = false;

  const closing = app.close().then(() => {
    closed = true;
  });
  await spans(app, 0);
  const waited = !closed;
  reply = 202;
  for (const post of posts) post.answer(202);
  await closing;

  const ids = posts.flatMap((post) => post.traces.map((span) => span.spanId));
  expect({ waited, requests: posts.length, sent: new Set(ids).size }).toEqual({
    waited: true,
    requests: 4,
    sent: 200,
  });
});

test("tab: with two requests in flight exportHealth counts each record once, and close at its limit drops each once (ADR 0206 d3)", async () => {
  reply = "held";
  const { app, clock } = await open();
  const health = app.controller(exportHealth);
  let last = health.get();
  health.watch((next) => {
    last = next;
  });
  await spans(app, 200);
  fire();
  await spans(app, 0);
  const inFlight = health.get();

  const closing = app.close();
  await spans(app, 0);
  clock.advance(1500);
  await closing;

  expect({ inFlight, requests: posts.length, last }).toEqual({
    inFlight: { kind: "sending", pending: 200, dropped: 0 },
    requests: 2,
    last: {
      kind: "failed",
      failure: "Telemetry storage did not accept the batch",
      pending: 0,
      dropped: 200,
    },
  });
});
