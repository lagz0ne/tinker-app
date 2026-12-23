import { createRouter, RouterProvider } from "@tanstack/react-router";
import { http, ws } from "@tinkered/bun/client";
import { createScope } from "@tinkered/core";
import { ScopeProvider } from "@tinkered/react";
import { createRoot } from "react-dom/client";

import { TinkerError, TinkerNotFound } from "~/base/fallbacks";
import { abortReasons } from "~/components/errors";
import { telemetry } from "~/components/telemetry";

import { greet } from "@/greet";
import { issues } from "@/issues";
import { whoMeta } from "@/issues/sign-in";
import { routeTree } from "@/routeTree.gen";
import { todo } from "@/todo";

/** The tab's one root. A real page hide, or a hot swap of this module, closes it. */
const stop = new AbortController();

const app = createScope({
  signal: stop.signal,
  capsules: [
    telemetry.browser({ service: "tinker-browser", console }),
    // The greeting is for a guest: one POST, so the home page waits for no socket (ADR 0215).
    http.client({ url: `${location.origin}/rpc` }),
    greet.api({ remote: http.client }),
    // `whoMeta`: the issue board's sign-in stand-in rides each message's meta. The socket opens
    // at its first message.
    ws.client({ url: `${location.origin.replace(/^http/, "ws")}/rpc`, meta: whoMeta }),
    // The todo feature: the live list over the socket, and its calls.
    todo.board({ read: ws.client }),
    todo.api({ remote: ws.client }),
    // The issue board: the team's parts over the socket, and its calls.
    issues.board({ read: ws.client }),
    issues.api({ remote: ws.client }),
  ],
});

window.addEventListener("pagehide", (event) => {
  if (!event.persisted) stop.abort(abortReasons.closed);
});

import.meta.hot?.dispose(async () => {
  stop.abort(abortReasons.closed);
  await app.closed;
});

const router = createRouter({
  routeTree,
  context: { scope: app },
  scrollRestoration: true,
  // A link fetches its route's code and loader on hover or focus, before the click (TanStack's default advice).
  defaultPreload: "intent",
  defaultErrorComponent: TinkerError,
  defaultNotFoundComponent: TinkerNotFound,
  Wrap: ({ children }) => <ScopeProvider scope={app}>{children}</ScopeProvider>,
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

createRoot(document.getElementById("app")!).render(<RouterProvider router={router} />);
