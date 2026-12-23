import { RouterProvider } from "@tanstack/react-router";
import { RouterClient } from "@tanstack/react-router/ssr/client";
import { ws } from "@tinkered/bun/client";
import { createScope } from "@tinkered/core";
import { createRoot, hydrateRoot } from "react-dom/client";

import { abortReasons } from "~/components/errors";
import { telemetry } from "~/components/telemetry";

import { whoMeta } from "@/issues/sign-in";

import { firstData, pageCapsules, pageRouter } from "./page";

/** The tab's one root. A real page hide, or a hot swap of this module, closes it. */
const stop = new AbortController();

/** The first screen's data, when the server drew it; dev and a failed render send none. */
const sent = document.getElementById("first-data")?.textContent;

const app = createScope({
  signal: stop.signal,
  capsules: [
    telemetry.browser({ service: "tinker-browser", console }),
    // `whoMeta`: the issue board's sign-in stand-in rides each message's meta. The socket opens
    // at its first message.
    ws.client({ url: `${location.origin.replace(/^http/, "ws")}/rpc`, meta: whoMeta }),
    ...pageCapsules({
      rpc: { url: `${location.origin}/rpc` },
      live: ws.client,
      first: firstData.parse(sent ? JSON.parse(sent) : {}),
    }),
  ],
});

window.addEventListener("pagehide", (event) => {
  if (!event.persisted) stop.abort(abortReasons.closed);
});

import.meta.hot?.dispose(async () => {
  stop.abort(abortReasons.closed);
  await app.closed;
});

const box = document.getElementById("app")!;

if (sent) {
  // The server's HTML stays on screen; React takes it over once the scope is up.
  const ready = await app.ready;
  hydrateRoot(box, <RouterClient router={pageRouter(app, ready)} />);
} else createRoot(box).render(<RouterProvider router={pageRouter(app)} />);
