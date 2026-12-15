import { LEVELS, operation, resource } from "@tinkered/core";
import type { Capsule, Observe } from "@tinkered/core";

import { logConsole } from "./console";
import { queue } from "./queue";
import { encodeValue, quiet, spanBody, spanSample } from "./records";
import type { Telemetry } from "./records";
import { logLevel, logSpans, spanHistory, telemetryService, telemetrySide } from "./settings";

/**
 * Transfers trusted records to the telemetry root; callers must not edit them afterward.
 * The server route validates outside data before this operation receives it.
 */
export const ingestTelemetry = operation({
  label: "telemetry.ingest",
  depends: { queue },
  input: (raw: unknown) => raw as Telemetry.Batch,
  run: ({ queue }, ctx) => queue.ingest(ctx.input),
});

export const flushTelemetry = operation({
  label: "telemetry.export",
  depends: { queue },
  run: ({ queue }) => queue.flush(),
});

const held = { role: "state", explain: "Holds spans and logs until a flush" } as const;
const sends = { role: "worker", explain: "Sends queued records" } as const;

/** Sends what reaches the queue: a timer sends it, close sends what is left. */
export const queueSend: Capsule.Hooks = {
  async start({ load, run, next }) {
    const owned = await load(queue, held, { ns: quiet });
    owned.start(() => run(flushTelemetry, { ns: quiet }, sends));
    await next();
  },
  async close({ load, next }) {
    await (await load(queue, held, { ns: quiet })).close(true);
    return next();
  },
};

/**
 * The sink of its own root: it taps the hose, then sends as `queueSend` does. Its own units
 * load and run in the quiet namespace, so the hose never shows them.
 */
export const queueSink: Capsule.Hooks = {
  ...queueSend,
  async start(event) {
    event.tap(
      await event.load(observer, { role: "state", explain: "Queues each record" }, { ns: quiet }),
    );
    const owned = await event.load(queue, held, { ns: quiet });
    owned.start(() => event.run(flushTelemetry, { ns: quiet }, sends));
    await event.next();
  },
};

/** Each native observer callback owns its queue and console work. */
export const observer = resource({
  label: "telemetry.observer",
  depends: {
    queue,
    service: telemetryService,
    side: telemetrySide,
    level: logLevel,
    history: spanHistory,
    show: logConsole,
    spans: logSpans,
    sample: spanSample,
    encodeValue,
    spanBody,
  },
  factory: (
    { queue, service, side, level, history, show, spans, sample, encodeValue, spanBody },
    ctx,
  ): Observe.Config => ({
    history,
    level,
    /**
     * A tab's span makes one record, the span (ADR 0206 d8): its `core.span` line shows only on
     * the tab's console, with `spans` on. A server side queues the line too.
     */
    export(span) {
      if (!sample.keeps(span)) return;

      queue.add("trace", side, spanBody.run({ input: { span, encoded: false }, ns: quiet }));

      const record: Telemetry.Log = {
        level: LEVELS.info,
        time: ctx.clock.currentTimeMillis(),
        service,
        side,
        traceId: span.traceId,
        spanId: span.spanId,
        attributes: undefined,
        msg: "core.span",
      };
      if (side !== "browser") queue.writeConsole(queue.add("log", side, record), record);
      else if (spans) show?.info(record);
      queue.publishQueued();
    },
    log(entry) {
      const record: Telemetry.Log = {
        level: entry.level,
        time: entry.time,
        service,
        side,
        traceId: entry.span?.traceId,
        spanId: entry.span?.spanId,
        attributes: Object.fromEntries(
          Object.entries(entry.attributes).map(([key, value]) => [
            key.slice(0, 256),
            encodeValue.run({ input: value, ns: quiet }),
          ]),
        ),
        msg: entry.message.slice(0, 2048),
      };
      const encoded = queue.add("log", side, record);
      if (side !== "browser") queue.writeConsole(encoded, record);
      else if (show) {
        if (record.level >= LEVELS.error) show.error(record);
        else if (record.level >= LEVELS.warn) show.warn(record);
        else show.info(record);
      }
      queue.publishQueued();
    },
  }),
});
