import { createRouter } from "@tanstack/react-router";
import { http } from "@tinkered/bun/client";
import type { Scope, transport } from "@tinkered/core";
import { ScopeProvider } from "@tinkered/react";
import { z } from "zod/mini";

import { TinkerError, TinkerNotFound } from "~/base/fallbacks";

import { greet } from "@/greet";
import { harnessPage } from "@/harness/client";
import { harnessApi } from "@/harness/contract";
import { issues } from "@/issues";
import { routeTree } from "@/routeTree.gen";
import { todo } from "@/todo";
import { todoShape } from "@/todo/contract";

// The page, as both sides build it: the tab (`browser.tsx`) and the server's render of the first
// screen (`page.server.tsx`). React keeps the server's HTML only when both draw the same.

/**
 * What the server read for the first screen. It goes to the tab inside the HTML, and both sides
 * start their boards from it. A render reads nothing else, so it can show only what is here.
 */
export const firstData = z.object({ todos: z.optional(z.array(todoShape)) });
export type FirstData = z.infer<typeof firstData>;

type Links = {
  /** The server's rpc path, for calls that need no socket. */
  readonly rpc: Parameters<typeof http.client>[0];
  /** The link of the live parts: the socket on a tab. */
  readonly live: { readonly call: transport.Call; readonly watch: transport.Watch };
  readonly first: FirstData;
};

/** The features' capsules, on this side's links. */
export const pageCapsules = ({ rpc, live, first }: Links) => [
  // The greeting is for a guest: one POST, so the home page waits for no socket (ADR 0215).
  http.client(rpc),
  greet.api({ remote: http.client }),
  // The todo feature: the live list over the socket, and its calls.
  todo.board({
    read: live,
    initial: first.todos && { todos: [{ read: "where", part: {}, members: first.todos }] },
  }),
  todo.api({ remote: live }),
  // The issue board: the team's parts over the socket, and its calls.
  issues.board({ read: live }),
  issues.api({ remote: live }),
  // The harness: one stream a thread, and two calls.
  harnessApi({ remote: live }),
  harnessPage,
];

/** `ready` is the started scope: with it, the first draw waits for nothing, as SSR needs. */
export const pageRouter = (scope: Scope.Starting, ready?: Scope.Handle) =>
  createRouter({
    routeTree,
    context: { scope },
    scrollRestoration: true,
    // A link fetches its route's code and loader on hover or focus, before the click (TanStack's default advice).
    defaultPreload: "intent",
    defaultErrorComponent: TinkerError,
    defaultNotFoundComponent: TinkerNotFound,
    Wrap: ({ children }) => <ScopeProvider scope={ready ?? scope}>{children}</ScopeProvider>,
  });

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof pageRouter>;
  }
}
