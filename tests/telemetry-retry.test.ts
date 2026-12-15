import { createScope, operation } from "@tinkered/core";
import type { Scope } from "@tinkered/core";
import { makeTestClock, makeTestRandom } from "@tinkered/core/testing";
import { afterAll, beforeEach, expect, test } from "vite-plus/test";
import { z } from "zod/mini";

import { httpBackend } from "~/components/http";
import { telemetry as tab } from "~/components/telemetry";
import { exportHealth, telemetry } from "~/components/telemetry/index.server";

/** The collector's answer to one POST; each test sets its own. */
let reply: (path: string, body: string) => Response;

/** Each POST the collector took, in order, with the status it answered. */
const posts: { path: string; body: string; status: number }[] = [];

const collector = Bun.serve({
  port: 0,
  fetch: async (request) => {
    const path = new URL(request.url).pathname;
    const body = await request.text();
    const response = reply(path, body);
    posts.push({ path, body, status: response.status });
    return response;
  },
});

const sends = {
  service: "retry-test",
  tracesUrl: new URL(`${collector.url}traces`),
  logsUrl: new URL(`${collector.url}logs`),
};

const step = operation({
  label: "test.step",
  input: z.int(),
  run: (_deps, ctx) => ctx.input + 1,
});

const poison = operation({
  label: "test.poison",
  input: z.int(),
  run: (_deps, ctx) => ctx.input,
});

const failure = "Telemetry storage did not accept the batch";

/**
 * The server sink on a test clock and a seeded random: every wait ends only when a test says.
 * Its console takes each log line, so only records the collector never took count in `dropped`.
 */
const open = (clock: ReturnType<typeof makeTestClock>, config = sends) =>
  createScope({
    clock,
    random: makeTestRandom({ seed: 124 }),
    capsules: [telemetry.server({ ...config, console: { write: () => true } })],
  }).ready;

/**
 * Runs `count` operations; each closes one span, which queues two records on a server side, the
 * span and its log line, and one in a tab (ADR 0206 d8). Then it gives queued work one turn, so a
 * send those records start has begun.
 */
const spans = async (app: Scope.Handle, count: number, op = step) => {
  for (let index = 0; index < count; index++) app.run(op, { input: index });
  await Promise.resolve();
};

/** The names of the spans in the trace POSTs the collector accepted. */
const spanNames = () =>
  posts
    .filter((post) => post.path === "/traces" && post.status === 204)
    .flatMap((post) =>
      JSON.parse(post.body).resourceSpans.flatMap(
        (group: { scopeSpans: { spans: { name: string }[] }[] }) =>
          group.scopeSpans.flatMap((scope) => scope.spans.map((span) => span.name)),
      ),
    );

beforeEach(() => {
  posts.length = 0;
  reply = () => new Response(null, { status: 204 });
});

afterAll(async () => {
  await collector.stop();
});

test("503: new records send nothing until the wait ends; the waits double from 1 s up to 60 s (#124)", async () => {
  reply = () => new Response(null, { status: 503 });
  const clock = makeTestClock();
  const app = await open(clock);
  const health = app.controller(exportHealth);
  await spans(app, 32);
  await expect.poll(() => health.get().kind).toBe("failed");

  for (const wait of [1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000]) {
    const before = posts.length;
    clock.advance(wait / 2 - 1);
    await spans(app, 1);
    expect(health.get().kind, `a send began before half of the ${wait} ms step`).toBe("failed");

    clock.advance(wait / 2 + 1);
    await spans(app, 1);
    await expect
      .poll(() => posts.length, { message: `one try once the ${wait} ms step ends` })
      .toBe(before + 2);
    await expect.poll(() => health.get().kind).toBe("failed");
  }

  await app.close();
});

for (const [form, value] of [
  ["seconds", "7"],
  ["an HTTP date", new Date(7000).toUTCString()],
]) {
  test(`429 with Retry-After in ${form}: no send before 7 s, one try at 7 s (#124)`, async () => {
    reply = () => new Response(null, { status: 429, headers: { "retry-after": value! } });
    const clock = makeTestClock();
    const app = await open(clock);
    const health = app.controller(exportHealth);
    await spans(app, 32);
    await expect.poll(() => health.get().kind).toBe("failed");

    clock.advance(6999);
    await spans(app, 1);
    const early = health.get().kind;
    clock.advance(1);
    await spans(app, 1);

    expect(early).toBe("failed");
    await expect.poll(() => posts.length).toBe(4);
    await app.close();
  });
}

test("503 with Retry-After: 0 still waits the step: new records send nothing before half of it (#124)", async () => {
  reply = () => new Response(null, { status: 503, headers: { "retry-after": "0" } });
  const clock = makeTestClock();
  const app = await open(clock);
  const health = app.controller(exportHealth);
  await spans(app, 32);
  await expect.poll(() => health.get().kind).toBe("failed");

  clock.advance(499);
  await spans(app, 1);

  expect(health.get().kind).toBe("failed");
  expect(posts).toHaveLength(2);
  await app.close();
});

test("429 with Retry-After: 3600 waits 60 s at most: no send before, one try at 60 s (#124)", async () => {
  reply = () => new Response(null, { status: 429, headers: { "retry-after": "3600" } });
  const clock = makeTestClock();
  const app = await open(clock);
  const health = app.controller(exportHealth);
  await spans(app, 32);
  await expect.poll(() => health.get().kind).toBe("failed");

  clock.advance(59_999);
  await spans(app, 1);
  const early = health.get().kind;
  clock.advance(1);
  await spans(app, 1);

  expect(early).toBe("failed");
  await expect.poll(() => posts.length).toBe(4);
  await app.close();
});

for (const status of [408, 502, 504]) {
  test(`${status}: the batch waits for a retry, not dropped (#124)`, async () => {
    reply = () => new Response(null, { status });
    const app = await open(makeTestClock());
    const health = app.controller(exportHealth);

    await spans(app, 32);

    await expect
      .poll(() => health.get())
      .toEqual({ kind: "failed", failure, pending: 64, dropped: 0 });
    await app.close();
  });
}

test("the timer's 1 s tick inside a longer wait sends nothing (#124)", async () => {
  reply = () => new Response(null, { status: 429, headers: { "retry-after": "7" } });
  const clock = makeTestClock();
  const app = await open(clock);
  const health = app.controller(exportHealth);
  let tries = 0;
  const unwatch = health.watch((next, previous) => {
    if (next.kind === "sending" && previous.kind !== "sending") tries++;
  });
  await spans(app, 32);
  await expect.poll(() => health.get().kind).toBe("failed");

  clock.advance(1000);
  await new Promise((resolve) => setImmediate(resolve));

  expect(tries).toBe(1);
  expect(posts).toHaveLength(2);
  unwatch();
  await app.close();
});

test("400: the refused batch is sent once, counts in dropped, and the spans after it arrive (#124)", async () => {
  reply = (path, body) =>
    new Response(null, {
      status: path === "/traces" && body.includes('"test.poison"') ? 400 : 204,
    });
  const app = await open(makeTestClock());
  const health = app.controller(exportHealth);

  await spans(app, 1, poison);
  await spans(app, 131);

  await expect.poll(() => health.get()).toEqual({ kind: "idle", pending: 0, dropped: 32 });
  expect(posts.filter((post) => post.body.includes('"test.poison"'))).toHaveLength(1);
  expect(spanNames()).toEqual(Array.from({ length: 100 }, () => "test.step"));
  await app.close();
});

test("one send, two answers: traces retried after a 503, logs refused with 400 and not sent again (#124)", async () => {
  let tracesUp = false;
  reply = (path) => new Response(null, { status: path === "/logs" ? 400 : tracesUp ? 204 : 503 });
  const clock = makeTestClock();
  const app = await open(clock);
  const health = app.controller(exportHealth);
  await spans(app, 32);
  await expect.poll(() => health.get().kind).toBe("failed");

  tracesUp = true;
  clock.advance(1000);

  await expect.poll(() => health.get()).toEqual({ kind: "idle", pending: 0, dropped: 32 });
  expect(spanNames()).toHaveLength(32);
  expect(posts.filter((post) => post.path === "/logs")).toHaveLength(1);
  await app.close();
});

test("no answer, the collector's port closed: each try waits out the step first (#124)", async () => {
  const down = Bun.serve({ port: 0, fetch: () => new Response(null) });
  const url = down.url;
  await down.stop(true);
  const clock = makeTestClock();
  const app = await open(clock, {
    service: "retry-test",
    tracesUrl: new URL(`${url}traces`),
    logsUrl: new URL(`${url}logs`),
  });
  const health = app.controller(exportHealth);
  let tries = 0;
  const unwatch = health.watch((next, previous) => {
    if (next.kind === "sending" && previous.kind !== "sending") tries++;
  });
  await spans(app, 32);
  await expect.poll(() => health.get().kind).toBe("failed");

  for (const wait of [1000, 2000, 4000]) {
    const before = tries;
    clock.advance(wait / 2 - 1);
    await spans(app, 1);
    expect(health.get().kind, `a try began before half of the ${wait} ms step`).toBe("failed");

    clock.advance(wait / 2 + 1);
    await spans(app, 1);
    await expect
      .poll(() => tries, { message: `one try once the ${wait} ms step ends` })
      .toBe(before + 1);
    await expect.poll(() => health.get().kind).toBe("failed");
  }

  unwatch();
  await app.close();
});

test("a success after failures leaves failed and puts the next wait back at 1 s (#124)", async () => {
  let status = 503;
  reply = () => new Response(null, { status });
  const clock = makeTestClock();
  const app = await open(clock);
  const health = app.controller(exportHealth);
  await spans(app, 32);
  await expect.poll(() => health.get().kind).toBe("failed");
  clock.advance(1000);
  await spans(app, 1);
  await expect.poll(() => posts.length).toBe(4);
  await expect.poll(() => health.get().kind).toBe("failed");

  status = 204;
  clock.advance(2000);
  await spans(app, 1);
  await expect.poll(() => health.get().kind).toBe("idle");
  status = 503;
  const before = posts.length;
  await spans(app, 32);
  await expect.poll(() => health.get().kind).toBe("failed");
  clock.advance(499);
  await spans(app, 1);
  const early = health.get().kind;
  clock.advance(501);
  await spans(app, 1);

  expect(early).toBe("failed");
  await expect.poll(() => posts.length).toBe(before + 4);
  await app.close();
});

test("close during a wait makes one last try at once and counts the rest in dropped (#124)", async () => {
  reply = () => new Response(null, { status: 503 });
  const app = await open(makeTestClock());
  const health = app.controller(exportHealth);
  let last = health.get();
  health.watch((next) => {
    last = next;
  });
  await spans(app, 32);
  await expect.poll(() => health.get().kind).toBe("failed");
  await spans(app, 10);

  await app.close();

  expect(posts).toHaveLength(4);
  expect(last).toEqual({ kind: "failed", failure, pending: 0, dropped: 84 });
});

for (const status of [500, 401]) {
  test(`${status}: the batch is refused, not retried, and counts in dropped (#124)`, async () => {
    reply = () => new Response(null, { status });
    const app = await open(makeTestClock());
    const health = app.controller(exportHealth);

    await spans(app, 32);

    await expect.poll(() => health.get()).toEqual({ kind: "idle", pending: 0, dropped: 64 });
    expect(posts).toHaveLength(2);
    await app.close();
  });
}

test("tab: the route's 503 holds the tab's next send until the wait ends (#124)", async () => {
  reply = () => new Response(null, { status: 503 });
  const clock = makeTestClock();
  const app = await createScope({
    clock,
    random: makeTestRandom({ seed: 124 }),
    tags: [
      httpBackend((input, init) =>
        fetch(new URL(input instanceof Request ? input.url : input, collector.url), init),
      ),
    ],
    capsules: [tab.browser({ service: "tab" })],
  }).ready;
  const health = app.controller(exportHealth);
  await spans(app, 64);
  await expect.poll(() => health.get().kind).toBe("failed");

  clock.advance(499);
  await spans(app, 1);
  const early = health.get().kind;
  clock.advance(501);
  await spans(app, 1);

  expect(early).toBe("failed");
  await expect
    .poll(() => posts.map((post) => post.path))
    .toEqual(["/api/telemetry", "/api/telemetry"]);
  await app.close();
});
