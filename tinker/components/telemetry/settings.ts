import { LEVELS, tag } from "@tinkered/core";
import type { Observe } from "@tinkered/core";
import { z } from "zod/mini";

export const telemetrySide = tag({
  label: "telemetry.side",
  parse: z.enum(["server", "browser", "ssr", "worker"]),
});

export const telemetryService = tag({
  label: "telemetry.service",
  parse: z.string().check(z.minLength(1)),
});

export const tracesUrl = tag({ label: "telemetry.tracesUrl", parse: z.instanceof(URL) });
export const logsUrl = tag({ label: "telemetry.logsUrl", parse: z.instanceof(URL) });

/** Info and 80 saved spans are safe without an app choice. */
export const logLevel = tag<Observe.Level>({
  label: "telemetry.logLevel",
  default: LEVELS.info,
  parse: z.union([z.literal(20), z.literal(30), z.literal(40), z.literal(50)]),
});

/**
 * The share of traces whose spans make records (ADR 0204). The default 1 sends every span. Its
 * threshold is worked out once, in `spanSample`.
 */
export const sampleRatio = tag<number>({
  label: "telemetry.sampleRatio",
  default: 1,
  parse: z.number().check(z.minimum(0), z.maximum(1)),
});

/**
 * Calls the listener when the page is hidden, until `stop` aborts (ADR 0206 d5, d6). The default
 * listens to the real page: `visibilitychange` on `document` when `visibilityState` is
 * `hidden`, and `pagehide`, which the browser fires on `window`, not on `document`. With no
 * `document` (a server, a worker) it does nothing. An effect default on the seam (ADR 0113).
 */
export const pageHide = tag<(listener: () => void, stop: AbortSignal) => void>({
  label: "telemetry.pageHide",
  default: (listener, stop) => {
    if (typeof document === "undefined") return;

    document.addEventListener(
      "visibilitychange",
      () => {
        if (document.visibilityState === "hidden") listener();
      },
      { signal: stop },
    );
    window.addEventListener("pagehide", listener, { signal: stop });
  },
});

export const spanHistory = tag<number>({
  label: "telemetry.spanHistory",
  default: 80,
  parse: z.int().check(z.minimum(0)),
});

/**
 * Whether a tab writes each span to its console. Off by default, as OpenTelemetry's
 * `ConsoleSpanExporter` is opt-in: with DevTools open, one line per span cost easel 4.4 s on
 * one socket message (#66). Spans still go to the collector.
 */
export const logSpans = tag<boolean>({ label: "telemetry.logSpans", default: false });
