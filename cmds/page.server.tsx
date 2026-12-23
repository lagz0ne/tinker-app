import {
  createRequestHandler,
  renderSsrHtmlResponse,
  RouterServer,
} from "@tanstack/react-router/ssr/server";
import { serve } from "@tinkered/bun";
import { http } from "@tinkered/bun/client";
import { createScope, operation, transport } from "@tinkered/core";
import { renderToString } from "react-dom/server";

import type { Routes } from "~/components/requests/index.server";

import { todo } from "@/todo";

import { firstData, pageCapsules, pageRouter } from "./page";
import { preloads, shell } from "./pages";

/**
 * Draws the first screen of any route on the server (TanStack Router's SSR), from the data its
 * row in the route table read. The page has the tab's own capsules, on a root of its own: a view
 * cannot reach the server's cells, so a part that no row read is drawn as not loaded yet, as a
 * tab starts. A route's loader calls the server as a tab would: over rpc, with the caller's
 * cookie, through each guard.
 */
const drawPage = operation({
  label: "page.draw",
  input: firstData,
  depends: { request: transport.request.required, url: serve.url },
  run: async ({ request, url }, { input: first, log }) => {
    const cookie = request.headers.get("cookie");
    const scope = createScope({
      capsules: pageCapsules({
        rpc: {
          url: new URL("/rpc", url.get() ?? request.url).href,
          headers: cookie ? { cookie } : {},
        },
        live: http.client,
        first,
      }),
    });

    try {
      const ready = await scope.ready;
      const answer = createRequestHandler({
        request,
        createRouter: () => pageRouter(scope, ready),
      });
      return await answer(({ router, responseHeaders }) => {
        // For one person, or old at once: no cache keeps it.
        responseHeaders.set("cache-control", "no-store");
        const code = router.state.matches.flatMap((match) => preloads[match.routeId] ?? []);
        const links = code.map((path) => `<link rel="modulepreload" href="${path}">`);
        // With `<` escaped, no text in the data can close the tag.
        const json = JSON.stringify(first).replaceAll("<", "\\u003c");
        const data = `<script type="application/json" id="first-data">${json}</script>`;

        const html = renderToString(<RouterServer router={router} />);
        // A function, not a string: a `$&` in the page is text, not a pattern.
        const drawn = shell
          // The router writes the doctype itself.
          .replace(/^<!doctype html>/i, "")
          .replace("</head>", () => `${links.join("")}</head>`)
          .replace('<div id="app"></div>', () => `<div id="app">${html}</div>${data}`);

        return renderSsrHtmlResponse({ router, responseHeaders, render: () => drawn });
      });
    } catch (error) {
      // The page still works: the tab draws it, as in dev.
      log.error("page.draw failed", { error: String(error) });
      return new Response(shell, { headers: { "content-type": "text/html; charset=utf-8" } });
    } finally {
      await scope.close();
    }
  },
});

/** A route with no data of its own: its row is `GET /*`. */
const anyPage = operation({
  label: "page.any",
  depends: { draw: drawPage },
  run: ({ draw }) => draw.run({ input: {} }),
});

const todoPage = operation({
  label: "page.todo",
  depends: { draw: drawPage, list: todo.board.todos },
  run: ({ draw, list }) => draw.run({ input: { todos: [...list.get()] } }),
});

/**
 * The route table's rows for pages. A route that shows data has a row that reads it; the first
 * row that fits wins. In dev no page reaches them: Vite serves it, and the tab draws.
 */
export const pageRows = { "GET /todo": todoPage, "GET /*": anyPage } satisfies Routes;
