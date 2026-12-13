import { namespace, operation, resource } from "@tinkered/core";
import type { Observe } from "@tinkered/core";
import type { z } from "zod/mini";

import type { span, logRecord, telemetryBatch } from "./records.server";
import { sampleRatio } from "./settings";

export declare namespace Telemetry {
  type Span = z.infer<typeof span>;
  type Log = z.infer<typeof logRecord>;
  type Batch = z.infer<typeof telemetryBatch>;
  type Side = Log["side"];
  type Health = { pending: number; dropped: number } & (
    | { kind: "idle" | "queued" | "sending" }
    | { kind: "failed"; failure: string }
  );
  type SpanBody = Omit<Span, "side">;
  /** Retained JSON is owned by the queue until storage accepts or refuses it. */
  type Record = { kind: "trace" | "log"; side: Side; json: string; bytes: number };
  /**
   * One kind's answer to a send, by the OTLP/HTTP failure rule: any 2xx is accepted; 408, 429,
   * 502, 503, 504 or no answer at all is retry; any other status is refused. `wait` is the
   * response's `Retry-After` in ms, when it had a readable one.
   */
  type Answer = { kind: "accepted" | "refused" } | { kind: "retry"; wait: number | undefined };
  type Delivery = { traces: Answer; logs: Answer };
  /** The span fields OTLP needs: a Core span fits, and so does one read back from a worker line. */
  type SpanFields = Pick<
    Observe.Span,
    | "traceId"
    | "spanId"
    | "parentSpanId"
    | "sampled"
    | "name"
    | "kind"
    | "start"
    | "end"
    | "status"
    | "error"
    | "attributes"
    | "events"
  >;
  /**
   * One line from the request thread to the telemetry worker: raw fields, no OTLP shape.
   * `encoded` 1 means every attribute value is already `encodeValue` output.
   */
  type Wire =
    | [
        tag: "s",
        side: Side,
        time: number,
        encoded: 0 | 1,
        traceId: string,
        spanId: string,
        parentSpanId: string | null,
        sampled: boolean,
        name: string,
        kind: Observe.Kind,
        start: number,
        end: number | null,
        status: "ok" | "failed" | null,
        error: string | null,
        attributes: { [key: string]: unknown },
        events: Observe.Event[],
      ]
    | [
        tag: "l",
        side: Side,
        encoded: 0 | 1,
        level: number,
        time: number,
        traceId: string | null,
        spanId: string | null,
        message: string,
        attributes: { [key: string]: unknown },
      ]
    | [tag: "b", batch: Batch];
}

/**
 * The exporter's own bucket: work run in it makes no span or log line (ADR 0119).
 * Telemetry encodes inside Core's export callback; a traced encode would export itself again.
 */
export const quiet = namespace({ observe: false });

/** Bounds one attribute value to its wire string; a bigint or a cycle still encodes. */
export const encodeValue = operation({
  label: "telemetry.encodeValue",
  input: (raw: unknown) => raw,
  run: (_deps, ctx): string => {
    const value = ctx.input;
    switch (typeof value) {
      case "string":
      case "number":
      case "boolean":
        return JSON.stringify(value).slice(0, 2048);
      case "bigint":
        return value.toString().slice(0, 2048);
      case "undefined":
        return "undefined";
    }
    try {
      return (
        JSON.stringify(value, (_key, entry) =>
          typeof entry === "bigint" ? entry.toString() : entry,
        ) ?? "undefined"
      ).slice(0, 2048);
    } catch {
      return "[Unserializable]";
    }
  },
});

/**
 * Shapes one span into its OTLP body; the in-process observer and the worker drain share it.
 * `encoded` comes from a worker line's flag: its values are already `encodeValue` output.
 */
export const spanBody = operation({
  label: "telemetry.spanBody",
  depends: { encodeValue },
  /** Trusted: only the exporter calls it, with a Core span or a worker line it already read. */
  input: (raw: unknown) => raw as { span: Telemetry.SpanFields; encoded: boolean },
  run: ({ encodeValue }, ctx): Telemetry.SpanBody => {
    const { span, encoded } = ctx.input;
    const [startTimeUnixNano, endTimeUnixNano] = [span.start, span.end ?? span.start].map(
      (time) => {
        const millis = Math.trunc(time);
        return millis === 0 ? "0" : `${millis}000000`;
      },
    );

    const attributes = Object.entries(span.attributes)
      .slice(0, 31)
      .map(([key, value]) => ({
        key: key.slice(0, 256),
        value: { stringValue: encoded ? (value as string) : encodeValue.run({ input: value }) },
      }));
    attributes.push({ key: "tinker.kind", value: { stringValue: span.kind } });

    return {
      traceId: span.traceId,
      spanId: span.spanId,
      parentSpanId: span.parentSpanId,
      flags: span.sampled ? 1 : 0,
      name: span.name.slice(0, 256),
      kind: 1,
      startTimeUnixNano: startTimeUnixNano!,
      endTimeUnixNano: endTimeUnixNano!,
      attributes,
      events: span.events.slice(0, 32).map((event) => {
        const millis = Math.trunc(event.time);
        return {
          name: event.name.slice(0, 256),
          timeUnixNano: millis === 0 ? "0" : `${millis}000000`,
          attributes: Object.entries(event.attributes)
            .slice(0, 31)
            .map(([key, value]) => ({
              key: key.slice(0, 256),
              value: {
                stringValue: encoded ? (value as string) : encodeValue.run({ input: value }),
              },
            })),
        };
      }),
      status:
        span.status === "failed"
          ? { code: 2, message: String(span.error).slice(0, 2048) }
          : { code: 1 },
    };
  },
});

/**
 * Which spans make records (ADR 0204), as OpenTelemetry's `ProbabilitySampler` decides: R is the
 * 56 rightmost bits of the trace id, T is `(1 - sampleRatio) * 2 ** 56`, and a span is kept when
 * R >= T. So each span of a trace gets the same choice, on every side with the same ratio.
 */
export const spanSample = resource({
  label: "telemetry.spanSample",
  depends: { ratio: sampleRatio },
  factory: ({ ratio }) => {
    /** A whole number, at most 2 ** 56: `1 - ratio` is a multiple of 2 ** -53. */
    const threshold = (1 - ratio) * 2 ** 56;
    const high = Math.floor(threshold / 2 ** 28);
    const low = threshold - high * 2 ** 28;

    return {
      /**
       * A failed span is always kept; the remote `sampled` hint is not read. R has 56 bits and a
       * number holds 53, so R and T are compared in two 28-bit halves of 7 hex digits each:
       * exact, with no string or `BigInt` per span. `code & 15` is a digit's value, plus 9 for
       * a letter. At ratio 1 the id is not read.
       */
      keeps(span: Pick<Observe.Span, "traceId" | "status">) {
        if (ratio === 1 || span.status === "failed") return true;

        let first = 0;
        let second = 0;
        for (let index = 18; index < 32; index++) {
          const code = span.traceId.charCodeAt(index);
          const digit = (code & 15) + (code > 57 ? 9 : 0);
          if (index < 25) first = first * 16 + digit;
          else second = second * 16 + digit;
        }
        return first > high || (first === high && second >= low);
      },
    };
  },
});
