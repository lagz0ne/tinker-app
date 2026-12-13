import { exits } from "@tinkered/cli/test";
import { createScope, operation, resource, tag } from "@tinkered/core";
import { makeTestClock } from "@tinkered/core/testing";
import { afterAll, beforeEach, expect, test } from "vite-plus/test";
import { z } from "zod/mini";

import { routes } from "~/components/requests/index.server";
import { exportHealth, telemetry } from "~/components/telemetry/index.server";

/** Keeps what the root sends, by path, so nothing leaves this machine. */
const sent: { traces: string[]; logs: string[] } = { traces: [], logs: [] };

const collector = Bun.serve({
  port: 0,
  fetch: async (request) => {
    const path = new URL(request.url).pathname === "/traces" ? "traces" : "logs";
    sent[path].push(await request.text());
    return new Response(null, { status: 204 });
  },
});

const sends = {
  service: "ingest-test",
  tracesUrl: new URL(`${collector.url}traces`),
  logsUrl: new URL(`${collector.url}logs`),
};

/** The two server sinks: this thread's, and the worker's (the built server's). */
const sinks = {
  server: () => telemetry.server(sends),
  thread: () =>
    telemetry.thread({
      ...sends,
      worker: new URL("../cmds/telemetry-worker.ts", import.meta.url),
    }),
};

/** A tab log line, as the tab's sink sends it. */
const tabLine = { time: Date.now(), level: 30, msg: "tab line", service: "tab", side: "browser" };

/** The names of the spans the collector took, in the order they came. */
const spansSent = () =>
  sent.traces.flatMap((body) =>
    JSON.parse(body).resourceSpans.flatMap(
      (group: { scopeSpans: { spans: { name: string }[] }[] }) =>
        group.scopeSpans.flatMap((scope) => scope.spans.map((span) => span.name)),
    ),
  );

const rowCount = tag({ label: "test.rows", parse: z.int() });

const step = operation({
  label: "test.step",
  input: z.int(),
  run: (_deps, ctx) => ctx.input + 1,
});

/** A keyed resource, as a table is: each row runs one operation in the build (#123). */
const table = resource({
  label: "test.table",
  config: { rows: rowCount.required },
  depends: { step },
  factory: ({ step }, { config }) =>
    Array.from({ length: config.rows }, (_, id) => step.run({ input: id })),
});

/** The in-process server sink on a test clock: its 1 s send timer never fires. */
const appOnTestClock = () =>
  createScope({
    clock: makeTestClock(),
    capsules: [exits({ file: process.env.TINKER_EXITS }), telemetry.server(sends)],
  }).ready;

beforeEach(() => {
  sent.traces.length = sent.logs.length = 0;
});

afterAll(async () => {
  await collector.stop();
});

for (const [name, make] of Object.entries(sinks)) {
  test(`${name}: a tab batch posted to /api/telemetry makes no server span or log line`, async () => {
    const sink = make();
    const stop = new AbortController();
    const app = await createScope({
      capsules: [
        exits({ file: process.env.TINKER_EXITS }),
        sink,
        routes({ stop: stop.signal, table: { "POST /api/telemetry": sink.route } }),
      ],
    }).ready;
    const post = () =>
      app.resolve(routes).fetch(
        new Request("http://app.example/api/telemetry", {
          method: "POST",
          headers: { "content-type": "application/json", origin: "http://app.example" },
          body: JSON.stringify({ traces: [], logs: [tabLine] }),
        }),
        app,
      );

    expect((await post())?.status).toBe(202);
    expect((await post())?.status).toBe(202);
    stop.abort();
    await app.close();

    // The server traced nothing for taking the batches: the one span is the start of the routes
    // capsule itself (a capsule's start is a span). The tab's own lines still go out.
    expect(spansSent()).toEqual(["routes.start"]);
    const logs = sent.logs
      .join("\n")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    // The one server line is that start span's own record.
    const serverLines = logs.filter((line) => line.side === "server");
    expect(serverLines.map((line) => line.msg)).toEqual(["core.span"]);
    expect(logs.filter((line) => line.msg === "tab line")).toHaveLength(2);
  });
}

test("server: spans that close in a keyed build a reader starts show in exportHealth after the task (#123)", async () => {
  const app = await appOnTestClock();

  app.resolve(table({ rows: 1 })).get();

  await expect
    .poll(() => app.controller(exportHealth).get())
    .toEqual({ kind: "queued", pending: 4, dropped: 0 });
  await app.close();
});

test("server: the 64th record, in a keyed build a reader starts, starts a send (#123)", async () => {
  const app = await appOnTestClock();

  app.resolve(table({ rows: 32 })).get();

  await expect
    .poll(spansSent)
    .toEqual([...Array.from({ length: 32 }, () => "test.step"), "test.table"]);
  await app.close();
});
