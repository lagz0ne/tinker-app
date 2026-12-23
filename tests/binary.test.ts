import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { http, ws } from "@tinkered/bun/client";
import { exits } from "@tinkered/cli/test";
import { createScope } from "@tinkered/core";
import type { Subprocess } from "bun";
import { chromium } from "playwright";
import { afterAll, afterEach, expect, test } from "vite-plus/test";

import { greet } from "@/greet";
import { issues } from "@/issues";
import { signIn, whoMeta } from "@/issues/sign-in";
import { todo } from "@/todo";

// The built server is one binary: Vite's client, its files and the telemetry worker are inside it.
// It runs from any folder, with nothing beside it.

const out = mkdtempSync(join(tmpdir(), "binary-"));
const children: Subprocess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) child.kill();
});

afterAll(() => rmSync(out, { recursive: true, force: true }));

/** The real `build:client`, then the real `build:server` with its outputs in a temp folder. */
async function build() {
  // The page build leaves its own plugins out under Vitest: this one is the real build.
  const { VITEST: _, ...env } = process.env;
  const client = Bun.spawn(["bun", "run", "build:client"], {
    env,
    cwd: new URL("..", import.meta.url).pathname,
    stdout: "ignore",
    stderr: "inherit",
  });
  expect(await client.exited).toBe(0);

  const pkg = await Bun.file(new URL("../package.json", import.meta.url)).json();
  const script = `${String(pkg.scripts["build:server"])} ${out}`;
  const made = Bun.spawn(["sh", "-c", script], {
    cwd: new URL("..", import.meta.url).pathname,
    stdout: "ignore",
    stderr: "inherit",
  });
  expect(await made.exited).toBe(0);
}

/** Runs the binary from an empty folder; resolves once it listens. */
async function start(collector: string) {
  const child = Bun.spawn([join(out, "server")], {
    cwd: mkdtempSync(join(tmpdir(), "binary-cwd-")),
    env: {
      PATH: process.env.PATH,
      PORT: "0",
      OTEL_SERVICE_NAME: "binary-test",
      VICTORIA_TRACES_URL: `${collector}/traces`,
      VICTORIA_LOGS_URL: `${collector}/logs`,
    },
    stdout: "pipe",
    stderr: "inherit",
  });
  children.push(child);

  const lines = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let seen = "";
  for (let next = await lines.read(); !next.done; next = await lines.read()) {
    seen += next.value;
    const url = /tinker: listening on (\S+)/.exec(seen)?.[1];
    if (url) return { child, url: new URL(url) };
  }

  throw new Error(`no listening line: ${seen}`);
}

/** A tab's scope over the socket, for a person of this name. */
async function tabOf(url: URL, who: string) {
  const tab = await createScope({
    capsules: [
      exits({ file: process.env.TINKER_EXITS }),
      ws.client({ url: `ws://${url.host}/rpc`, meta: whoMeta }),
      todo.api({ remote: ws.client }),
      issues.api({ remote: ws.client }),
    ],
  }).ready;
  tab.run(signIn, { input: { name: who } });
  return tab;
}

/** The server draws the first screen of each route, and the page takes it over in a browser. */
async function drawsPages(url: URL) {
  const html = async (path: string) => {
    const reply = await fetch(new URL(path, url));
    return { status: reply.status, text: await reply.text() };
  };
  const tab = await tabOf(url, "ana");
  const title = "</script><b>$& milk";
  await tab.run(todo.api["todo.add"], { input: { title } });
  await tab.run(issues.api["team.create"], { input: { teamId: "ENG" } });
  await tab.run(issues.api["issue.create"], { input: { teamId: "ENG", title: "Secret plan" } });

  // A loader's call is in the page, and so is a board's data; text in it stays text.
  expect((await html("/")).text).toContain("<p>Hello, world.</p>");
  const list = await html("/todo");
  expect(list.text).toContain("&lt;/script&gt;&lt;b&gt;$&amp; milk");
  expect(list.text).not.toContain(title);
  expect(list.text).toMatch(/<link rel="modulepreload" href="\/assets\/todo-[^"]+">/);
  // The render has no way to a part that no row read: a team's issues stay on the server.
  const team = await html("/issues/ENG");
  expect(team).toMatchObject({ status: 200, text: expect.stringContaining("Loading.") });
  expect(team.text).not.toContain("Secret plan");
  expect((await html("/a/b")).status).toBe(404);

  const browser = await chromium.launch();
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(new URL("/todo", url).href);
  const drawn = await page.locator("main").elementHandle();
  await page.getByRole("checkbox").click();
  await expect.poll(() => page.getByRole("checkbox").isChecked()).toBe(true);
  // The same element: React took the server's page over, and did not draw it again.
  expect(await drawn?.evaluate((node) => node.isConnected)).toBe(true);
  expect(errors).toEqual([]);

  await browser.close();
  await tab.close();
}

test("the binary draws and serves the page, its files and rpc, and sends traces from its worker", async () => {
  await build();
  const posts: string[] = [];
  const collector = Bun.serve({
    port: 0,
    fetch: (request) => (posts.push(new URL(request.url).pathname), new Response(null)),
  });
  const { child, url } = await start(`http://localhost:${collector.port}`);

  // A deep link gets the page; each file it links loads from the root.
  const html = await fetch(new URL("/issues/ENG/1", url)).then((reply) => reply.text());
  const links = [...html.matchAll(/(?:src|href)="(\/[^"]+)"/g)].map((match) => match[1]!);
  expect(links.length).toBeGreaterThan(0);
  for (const link of links) expect((await fetch(new URL(link, url))).status).toBe(200);

  // rpc on one path, both wires: a POST, as a tab calls the greeting, and the socket.
  for (const wire of [
    [http.client({ url: `http://${url.host}/rpc` }), greet.api({ remote: http.client })],
    [ws.client({ url: `ws://${url.host}/rpc` }), greet.api({ remote: ws.client })],
  ]) {
    const tab = await createScope({
      capsules: [exits({ file: process.env.TINKER_EXITS }), ...wire],
    }).ready;
    expect(await tab.run(greet.api.greet, { input: { name: "bin" } })).toMatchObject({
      text: expect.stringContaining("bin"),
    });
    await tab.close();
  }

  await drawsPages(url);

  // A stop flushes the worker: its traces reach the collector.
  child.kill("SIGTERM");
  expect(await child.exited).toBe(143);
  await collector.stop();
  expect(posts).toContain("/traces");
}, 60_000);
