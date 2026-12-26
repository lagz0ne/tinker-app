import { serve } from "@tinkered/bun";
import { exits } from "@tinkered/cli/test";
import { createScope } from "@tinkered/core";
import { makeTestClock } from "@tinkered/core/testing";
import { afterEach, expect, test } from "vite-plus/test";

import { routes } from "~/components/requests/index.server";

import { gate, gatePath } from "@/harness/gate.server";
import { harness } from "@/harness/harness.server";
import { hide } from "@/harness/hide.server";
import { sqlite } from "@/harness/sqlite.server";

// The model's door: who may call, and what goes on to the API.

const closers: Array<() => unknown> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

/** The API behind the door. It says what came, or fails as the real one does. */
const listenApi = () => {
  const api = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const { pathname, search } = new URL(request.url);
      const said = await request.text();
      if (said === "too much") {
        const headers = { "retry-after": "7", "x-should-retry": "true" };
        return Response.json({ error: { type: "rate_limit_error" } }, { status: 429, headers });
      }

      const headers = Object.fromEntries(request.headers);
      return Response.json({ to: pathname + search, headers, said });
    },
  });
  closers.push(() => api.stop(true));
  return `http://localhost:${api.port}`;
};

async function boot(key?: string) {
  const clock = makeTestClock({ now: 1000 });
  const stop = new AbortController();
  const store = sqlite({});
  const main = harness({
    log: store.log,
    queue: store.queue,
    timers: store.timers,
    names: ["tinker"],
    leaseMs: 1000,
  });
  const door = gate({ key, url: listenApi() });
  const table = routes({
    stop: stop.signal,
    table: { [`POST ${gatePath}/v1/messages`]: door.messages },
  });
  const server = await createScope({
    clock,
    capsules: [
      exits({ file: process.env.TINKER_EXITS }),
      serve({ port: 0, handlers: [table], stdout: { write: () => true } }),
      store,
      main,
      door,
      table,
    ],
  }).ready;
  closers.push(() => server.close());

  const take = async () => {
    const input = { consumer: "a", agents: ["tinker"] };
    const got = await server.run(main.take, { input });
    if (got.kind !== "lease") throw new Error("no thread was free");
    return got;
  };
  await server.run(main.send, { input: { thread: "t", text: "Hi" } });
  const url = new URL(`${gatePath}/v1/messages?beta=true`, server.resolve(serve.url).get() ?? "");
  return {
    clock,
    take,
    leave: (lease: { thread: string; number: number }) =>
      server.run(main.leave, { input: { lease } }),
    call: (given: string, body = "hello", headers: Record<string, string> = {}) =>
      fetch(url, { method: "POST", body, headers: { "x-api-key": given, ...headers } }),
  };
}

test("a call with the key of a lease goes on with the real key, and the rest as it is", async () => {
  const live = await boot("real");
  const { key } = await live.take();
  const extra = { "anthropic-beta": "a,b", "x-new": "1", authorization: "Bearer mine" };
  const answer = await live.call(key, "hello", extra);

  expect(answer.status).toBe(200);
  const got = await answer.json();
  expect(got).toMatchObject({ to: "/v1/messages?beta=true", said: "hello" });
  expect(got.headers).toMatchObject({
    "x-api-key": "real",
    "anthropic-beta": "a,b",
    "x-new": "1",
  });
  expect(got.headers).not.toHaveProperty("authorization");
});

test("an error of the API comes back as it is, with the time to wait", async () => {
  const live = await boot("real");
  const { key } = await live.take();
  const answer = await live.call(key, "too much");

  expect(answer.status).toBe(429);
  expect(answer.headers.get("retry-after")).toBe("7");
  expect(await answer.json()).toEqual({ error: { type: "rate_limit_error" } });
});

test("a key ends with its lease: late it may try again, given back it may not", async () => {
  const live = await boot("real");
  const { key, lease } = await live.take();
  live.clock.advance(1000);
  const late = await live.call(key);
  expect([late.status, late.headers.get("x-should-retry")]).toEqual([503, "true"]);

  await live.leave(lease);
  const gone = await live.call(key);
  expect([gone.status, gone.headers.get("x-should-retry")]).toEqual([401, "false"]);
  expect(await gone.json()).toMatchObject({ error: { type: "authentication_error" } });

  const next = await live.take();
  expect(next.key).not.toBe(key);
  expect((await live.call(next.key)).status).toBe(200);
  expect((await live.call(key)).status).toBe(401);
});

test("a call with no key of ours is refused, also with the real one", async () => {
  const live = await boot("real");
  await live.take();
  expect((await live.call("")).status).toBe(401);
  expect((await live.call("real")).status).toBe(401);
});

test("a server with no model key says so", async () => {
  const live = await boot();
  const { key } = await live.take();
  const answer = await live.call(key);
  expect(answer.status).toBe(403);
  expect(await answer.json()).toMatchObject({
    error: { message: expect.stringContaining("ANTHROPIC_API_KEY") },
  });
});

test("a consumer hides its first environment on Linux, and elsewhere it says so", async () => {
  for (const [platform, kind] of [
    [process.platform, process.platform === "linux" ? "hidden" : "elsewhere"],
    ["darwin", "elsewhere"],
  ] as const) {
    const scope = await createScope({
      capsules: [exits({ file: process.env.TINKER_EXITS }), hide({ platform })],
    }).ready;
    closers.push(() => scope.close());
    expect(scope.run(hide.hideSelf)).toEqual({ kind });
  }
});
