import { resource } from "@tinkered/core";

import { httpBackend } from "~/components/http";

import type { Telemetry } from "./records";
import { logsUrl, telemetryService, telemetrySide, tracesUrl } from "./settings";

const accepted: Telemetry.Answer = { kind: "accepted" };
const refused: Telemetry.Answer = { kind: "refused" };
const unanswered: Telemetry.Answer = { kind: "retry", wait: undefined };

/** The statuses OTLP/HTTP lets a client send again; any other failure status is final. */
const retryable = [408, 429, 502, 503, 504];

/** `Retry-After` as a count of seconds; any other value is read as an HTTP date. */
const seconds = /^\d+$/;

/** Sends cached JSON without observing its own HTTP requests (ADR 0102). */
export const delivery = resource({
  label: "telemetry.delivery",
  depends: {
    side: telemetrySide,
    service: telemetryService,
    tracesUrl: tracesUrl.optional,
    logsUrl: logsUrl.optional,
    backend: httpBackend,
  },
  factory: ({ side, service, tracesUrl, logsUrl, backend }, ctx) => {
    let traces: URL | undefined;
    let logs: URL | undefined;
    if (side !== "browser") {
      if (!tracesUrl.present) return ctx.raise("MissingTag", { label: "telemetry.tracesUrl" });
      if (!logsUrl.present) return ctx.raise("MissingTag", { label: "telemetry.logsUrl" });

      traces = tracesUrl.value;
      logs = new URL(logsUrl.value);
      logs.searchParams.set("_time_field", "time");
      logs.searchParams.set("_msg_field", "msg");
      logs.searchParams.set("_stream_fields", "service,side");
    }

    const owned = {
      /**
       * Reads one response by the OTLP/HTTP rule. A `Retry-After` date counts from the scope's
       * clock; the queue waits at least its backoff step, whatever the header says.
       */
      readAnswer(response: Response): Telemetry.Answer {
        if (response.ok) return accepted;
        if (!retryable.includes(response.status)) return refused;

        const header = response.headers.get("retry-after")?.trim();
        if (!header) return unanswered;
        const wait = seconds.test(header)
          ? Number(header) * 1000
          : Date.parse(header) - ctx.clock.currentTimeMillis();
        return { kind: "retry", wait: Number.isNaN(wait) ? undefined : Math.max(wait, 0) };
      },
      /** Each kind's answer; a kind with no records is accepted without a request. */
      async send(records: Telemetry.Record[], signal: AbortSignal): Promise<Telemetry.Delivery> {
        const browser = side === "browser";
        let batches: { url: string; body: string | undefined; contentType: string }[];
        if (browser) {
          const traces = records
            .filter((record) => record.kind === "trace")
            .map((record) => `{"side":"${record.side}",${record.json.slice(1)}`);
          const lines = records
            .filter((record) => record.kind === "log")
            .map((record) => record.json);
          batches = [
            {
              url: "/api/telemetry",
              body: `{"traces":[${traces.join(",")}],"logs":[${lines.join(",")}]}`,
              contentType: "application/json",
            },
          ];
        } else {
          const groups = ["server", "browser", "ssr", "worker"].flatMap((side) => {
            const spans = records
              .filter((record) => record.kind === "trace" && record.side === side)
              .map((record) => record.json);
            if (!spans.length) return [];

            const resource = JSON.stringify({
              attributes: [
                { key: "service.name", value: { stringValue: service } },
                { key: "tinker.side", value: { stringValue: side } },
              ],
            });
            return [
              `{"resource":${resource},"scopeSpans":[{"scope":{"name":"tinker.start"},"spans":[${spans.join(",")}]}]}`,
            ];
          });
          const lines = records
            .filter((record) => record.kind === "log")
            .map((record) => record.json);
          batches = [
            {
              url: traces!.href,
              body: groups.length ? `{"resourceSpans":[${groups.join(",")}]}` : undefined,
              contentType: "application/json",
            },
            {
              url: logs!.href,
              body: lines.length ? lines.join("\n") : undefined,
              contentType: "application/stream+json",
            },
          ];
        }

        const [first, second] = await Promise.all(
          batches.map(async ({ url, body, contentType }) => {
            if (body === undefined) return accepted;
            try {
              const response = await backend(url, {
                method: "POST",
                headers: { "content-type": contentType },
                body,
                signal,
                redirect: "error",
                ...(browser ? { credentials: "same-origin", keepalive: true } : {}),
              });
              await response.body?.cancel();
              return owned.readAnswer(response);
            } catch {
              return unanswered;
            }
          }),
        );
        return { traces: first!, logs: browser ? first! : second! };
      },
    };
    return owned;
  },
});
