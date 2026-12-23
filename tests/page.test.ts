import { http, serve } from "@tinkered/bun";
import { exits } from "@tinkered/cli/test";
import { createScope, transport } from "@tinkered/core";
import { afterAll, expect, test } from "vite-plus/test";

import { routes } from "~/components/requests/index.server";

import { greet } from "@/greet";
import { greetOps } from "@/greet/greet.server";
import { issues } from "@/issues";
import { demoSignIn, issueOps, membersOnly } from "@/issues/ops.server";
import { todo } from "@/todo";
import { todoOps } from "@/todo/ops.server";

type Pages = typeof import("../cmds/page.server");

/** The cmd's own page rows; the lint bans a static parent import. */
const { pageRows }: Pages = await import(new URL("../cmds/page.server.tsx", import.meta.url).href);

// The first screen as the server draws it: a real port, since a loader calls the server over rpc.
// `tests/binary.test.ts` opens the built page in a browser.

const stop = new AbortController();
const rpc = http.server({ path: "/rpc", services: [greet.api, issues.board, issues.api] });
const table = routes({ stop: stop.signal, table: pageRows });

const server = await createScope({
  capsules: [
    exits({ file: process.env.TINKER_EXITS }),
    serve({ port: 0, handlers: [rpc, table], paths: ["/*"] }),
    greet.api({ implement: greetOps }),
    todo.board({ serve: true }),
    todo.api({ implement: todoOps }),
    issues.board({ serve: true, onStart: [demoSignIn, membersOnly] }),
    issues.api({ implement: issueOps, onStart: [demoSignIn] }),
    rpc,
    table,
  ],
}).ready;

afterAll(() => server.close());

const url = (path: string) => new URL(path, server.resolve(serve.url).get() ?? undefined);

const open = async (path: string) => {
  const reply = await fetch(url(path));
  return { status: reply.status, html: await reply.text(), headers: reply.headers };
};

test("a loader's call is in the page, and the tab gets its answer with it", async () => {
  const { status, html, headers } = await open("/");

  expect(status).toBe(200);
  expect(headers.get("cache-control")).toBe("no-store");
  expect(html).toContain("<p>Hello, world.</p>");
});

test("a row's data is drawn, and sent for the tab to start from; text in it stays text", async () => {
  const title = "</script>$& milk";
  const { id } = await server.run(todo.api["todo.add"], { input: { title } });
  const { html } = await open("/todo");
  const sent = /id="first-data">(.*?)<\/script>/.exec(html)?.[1] ?? "";

  expect(html).toContain("&lt;/script&gt;$&amp; milk");
  expect(JSON.parse(sent)).toEqual({ todos: [{ id, title, done: false }] });
});

test("a part that no row read is drawn as not loaded yet: a render cannot reach the server's cells", async () => {
  const { html } = await open("/issues/ENG");

  expect(html).toContain("Loading.");
  expect(html).toContain('id="first-data">{}</script>');
});

test("a path with no route is a 404 page", async () => {
  expect(await open("/a/b")).toMatchObject({
    status: 404,
    html: expect.stringContaining("Not found"),
  });
});

test("a draw that fails sends the empty page, and the tab draws it", async () => {
  const left = new Request(url("/tinker"), { signal: AbortSignal.abort() });
  const reply = await server.run(pageRows["GET /*"], { tags: [transport.request(left)] });

  expect(reply.status).toBe(200);
  expect(await reply.text()).toContain('<div id="app"></div>');
});
