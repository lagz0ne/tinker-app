import { createScope, operation } from "@tinkered/core";
import type { Scope } from "@tinkered/core";
import { makeTestClock } from "@tinkered/core/testing";
import { afterAll, beforeEach, expect, test } from "vite-plus/test";
import { z } from "zod/mini";

import { httpBackend } from "~/components/http";
import { routes } from "~/components/requests/index.server";
import { telemetry as tab } from "~/components/telemetry";
import { exportHealth, telemetry } from "~/components/telemetry/index.server";

/** Each POST the collector took: the server's OTLP traces and logs, and the tab's batches. */
const posts: { path: string; body: string }[] = [];

/** Each console line a sink wrote: a server root's JSON text, a tab's shown records. */
const printed: string[] = [];

const collector = Bun.serve({
  port: 0,
  fetch: async (request) => {
    posts.push({ path: new URL(request.url).pathname, body: await request.text() });
    return new Response(null, { status: 204 });
  },
});

const sends = {
  service: "sample-test",
  tracesUrl: new URL(`${collector.url}traces`),
  logsUrl: new URL(`${collector.url}logs`),
  console: { write: (text: string) => printed.push(text) },
};

const shown = (value: unknown) => {
  printed.push(JSON.stringify(value));
};

/**
 * The three sinks that make spans: this thread's, the worker's, and the tab's. The tab writes a
 * span to its console only with `spans` on (`telemetry.logSpans`), so d5 can see the line.
 */
const sinks = {
  server: (sample: { sampleRatio?: number }) => ({
    capsules: [telemetry.server({ ...sends, ...sample })],
  }),
  thread: (sample: { sampleRatio?: number }) => ({
    capsules: [
      telemetry.thread({
        ...sends,
        ...sample,
        worker: new URL("../cmds/telemetry-worker.ts", import.meta.url),
      }),
    ],
  }),
  tab: (sample: { sampleRatio?: number }) => ({
    tags: [
      httpBackend((input, init) =>
        fetch(new URL(input instanceof Request ? input.url : input, collector.url), init),
      ),
    ],
    capsules: [
      tab.browser({
        service: "tab",
        console: { info: shown, warn: shown, error: shown },
        spans: true,
        ...sample,
      }),
    ],
  }),
};

/** At 0.5 the threshold is 0x80000000000000: the first id is kept, the second is not. */
const kept = `${"0".repeat(18)}80000000000000`;
const notKept = `${"f".repeat(18)}7fffffffffffff`;

const child = operation({
  label: "test.child",
  input: z.int(),
  run: (_deps, ctx) => ctx.input + 1,
});

/** One trace of three spans: a parent and its two children. */
const parent = operation({
  label: "test.parent",
  input: z.int(),
  depends: { child },
  run: ({ child }, ctx) => child.run({ input: ctx.input }) + child.run({ input: ctx.input + 1 }),
});

const broken = operation({
  label: "test.broken",
  input: z.int(),
  run: (): number => {
    throw new Error("broken step");
  },
});

/** A parent that does not fail, though its child does. */
const guarded = operation({
  label: "test.guarded",
  input: z.int(),
  depends: { broken },
  run: ({ broken }, ctx) => {
    try {
      return broken.run({ input: ctx.input });
    } catch {
      return -1;
    }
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

/** Runs `op` in a session that carries this trace id, as a remote caller's context would. */
const inTrace = (app: Scope.Handle, traceId: string, op = parent, sampled = true) =>
  app
    .createSession({ trace: { traceId, parentSpanId: "1".repeat(16), sampled } })
    .run(op, { input: 1 });

/** The spans the collector took, from server and tab batches alike. */
const spansOut = (): { traceId: string; spanId: string; name: string }[] =>
  posts.flatMap(({ path, body }) => {
    if (path === "/api/telemetry") return JSON.parse(body).traces;
    if (path !== "/traces") return [];
    return JSON.parse(body).resourceSpans.flatMap((group: { scopeSpans: { spans: unknown[] }[] }) =>
      group.scopeSpans.flatMap((scope) => scope.spans),
    );
  });

/** The log lines the collector took, from server and tab batches alike. */
const logsOut = (): { msg: string; traceId?: string; spanId?: string }[] =>
  posts.flatMap(({ path, body }) => {
    if (path === "/api/telemetry") return JSON.parse(body).logs;
    if (path !== "/logs") return [];
    return body
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  });

beforeEach(() => {
  posts.length = printed.length = 0;
});

afterAll(async () => {
  await collector.stop();
});

test("with no sampleRatio, and with 1, every span of every trace goes out (ADR 0204 d1)", async () => {
  const low = `${"0".repeat(31)}1`;

  for (const sample of [{}, { sampleRatio: 1 }]) {
    const app = await createScope(sinks.server(sample)).ready;
    inTrace(app, low);
    await app.close();
  }

  const names = spansOut()
    .filter((span) => span.traceId === low)
    .map((span) => span.name);
  expect(names.sort()).toEqual([...Array(4).fill("test.child"), "test.parent", "test.parent"]);
});

test("a sampleRatio outside 0 to 1 fails its root's start, naming telemetry.sampleRatio (ADR 0204 d1)", async () => {
  const failureOf = async (sampleRatio: number) => {
    try {
      await createScope(sinks.server({ sampleRatio })).close();
      return { sampleRatio, kind: undefined, label: undefined };
    } catch (error) {
      const { kind, payload } = Object(error);
      return { sampleRatio, kind, label: Object(payload).label };
    }
  };

  const ratios = [-0.1, 1.5, Number.NaN];

  expect(await Promise.all(ratios.map(failureOf))).toEqual(
    ratios.map((sampleRatio) => ({
      sampleRatio,
      kind: "DataValidationFailed",
      label: "telemetry.sampleRatio",
    })),
  );
});

for (const [ratio, edge, below] of [
  [0.5, "80000000000000", "7fffffffffffff"],
  [0.2, "ccccccccccccd0", "cccccccccccccf"],
] as const) {
  test(`at ${ratio} a trace whose last 7 bytes are ${edge} is kept and ${below} is not, whatever the 9 in front (ADR 0204 d2)`, async () => {
    const ids = ["0", "f"].flatMap((front) => [edge, below].map((tail) => front.repeat(18) + tail));
    const app = await createScope(sinks.server({ sampleRatio: ratio })).ready;

    for (const id of ids) inTrace(app, id, child);
    await app.close();

    const out = new Set(spansOut().map((span) => span.traceId));
    expect(ids.filter((id) => out.has(id))).toEqual([ids[0], ids[2]]);
  });
}

for (const [name, open] of Object.entries(sinks)) {
  test(`${name}: at 0.5 a kept trace goes out whole, and of a trace not kept no span goes out (ADR 0204 d3)`, async () => {
    const app = await createScope(open({ sampleRatio: 0.5 })).ready;

    inTrace(app, kept);
    inTrace(app, notKept);
    await app.close();

    const out = spansOut();
    expect(
      out
        .filter((span) => span.traceId === kept)
        .map((span) => span.name)
        .sort(),
    ).toEqual(["test.child", "test.child", "test.parent"]);
    expect(out.filter((span) => span.traceId === notKept)).toEqual([]);
  });

  test(`${name}: a span not kept makes no trace record, no core.span line and no console line (ADR 0204 d5)`, async () => {
    const app = await createScope(open({ sampleRatio: 0.5 })).ready;

    inTrace(app, kept, child);
    inTrace(app, notKept, child);
    await app.close();

    const traces = spansOut().map((span) => span.traceId);
    const lines = logsOut().map((line) => line.traceId);
    const consoleIds = [kept, notKept].filter((id) => printed.some((text) => text.includes(id)));
    expect({ traces, lines, consoleIds }).toEqual({
      traces: [kept],
      lines: name === "tab" ? [] : [kept],
      consoleIds: [kept],
    });
  });
}

test("the traces kept at 0.1 are among those kept at 0.5 (ADR 0204 d3)", async () => {
  const ids = Array.from(
    { length: 15 },
    (_, index) => "0".repeat(18) + (index + 1).toString(16).repeat(14),
  );
  const keptAt = async (sampleRatio: number) => {
    posts.length = 0;
    const app = await createScope(sinks.server({ sampleRatio })).ready;

    for (const id of ids) inTrace(app, id, child);
    await app.close();

    const out = new Set(spansOut().map((span) => span.traceId));
    return ids.filter((id) => out.has(id)).map((id) => id.at(-1));
  };

  const [tenth, half] = [await keptAt(0.1), await keptAt(0.5)];

  expect({ tenth, half }).toEqual({
    tenth: ["e", "f"],
    half: ["8", "9", "a", "b", "c", "d", "e", "f"],
  });
});

test("at 0 a span that failed goes out with its core.span line; its parent that did not fail does not (ADR 0204 d4)", async () => {
  const id = "f".repeat(32);
  const app = await createScope(sinks.server({ sampleRatio: 0 })).ready;

  inTrace(app, id, guarded);
  await app.close();

  const spans = spansOut().filter((span) => span.traceId === id);
  const lines = logsOut().filter((line) => line.traceId === id && line.msg === "core.span");
  expect(spans.map((span) => span.name)).toEqual(["test.broken"]);
  expect(lines.map((line) => line.spanId)).toEqual([spans[0]?.spanId]);
});

test("at 0 a log line the app writes inside a span still goes out; the span does not (ADR 0204 d6)", async () => {
  const app = await createScope(sinks.server({ sampleRatio: 0 })).ready;

  inTrace(app, kept, noted);
  await app.close();

  expect(spansOut()).toEqual([]);
  expect(logsOut().map((line) => line.msg)).toEqual(["app line"]);
});

for (const name of ["server", "thread"] as const) {
  test(`${name}: at 0 a tab's batch posted to the route goes out whole; the server's own spans do not (ADR 0204 d7)`, async () => {
    const sink = sinks[name]({ sampleRatio: 0 }).capsules[0]!;
    const stop = new AbortController();
    const app = await createScope({
      capsules: [sink, routes({ stop: stop.signal, table: { "POST /api/telemetry": sink.route } })],
    }).ready;
    const tabSpan = {
      side: "browser",
      traceId: notKept,
      spanId: "2".repeat(16),
      flags: 1,
      name: "tab.click",
      kind: 1,
      startTimeUnixNano: "1000000",
      endTimeUnixNano: "2000000",
      attributes: [],
      events: [],
      status: { code: 1 },
    };
    const tabLine = { time: 1, level: 30, msg: "tab line", service: "tab", side: "browser" };

    const response = await app.resolve(routes).fetch(
      new Request("http://app.example/api/telemetry", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://app.example" },
        body: JSON.stringify({ traces: [tabSpan], logs: [tabLine] }),
      }),
      app,
    );
    stop.abort();
    await app.close();

    expect(response?.status).toBe(202);
    expect(spansOut().map((span) => span.name)).toEqual(["tab.click"]);
    expect(logsOut().map((line) => line.msg)).toEqual(["tab line"]);
  });
}

test("the remote sampled hint is not read: false with a kept id goes out, true with an id not kept does not (ADR 0204 d8)", async () => {
  const app = await createScope(sinks.server({ sampleRatio: 0.5 })).ready;

  inTrace(app, kept, child, false);
  inTrace(app, notKept, child, true);
  await app.close();

  expect(spansOut().map((span) => span.traceId)).toEqual([kept]);
});

test("spans not kept do not count in exportHealth's dropped (ADR 0204 d9)", async () => {
  const app = await createScope({
    clock: makeTestClock(),
    capsules: [telemetry.server({ ...sends, sampleRatio: 0.5 })],
  }).ready;

  inTrace(app, kept);
  inTrace(app, notKept);

  await expect
    .poll(() => app.controller(exportHealth).get())
    .toEqual({ kind: "queued", pending: 6, dropped: 0 });
  await app.close();
});
