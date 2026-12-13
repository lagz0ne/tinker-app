import { resource } from "@tinkered/core";

import { abortReasons } from "~/components/errors";

import { consoleOutput } from "./console";
import { delivery } from "./delivery";
import { exportHealth } from "./health";
import type { Telemetry } from "./records";
import { telemetrySide } from "./settings";

/**
 * Retains records within count and byte bounds; this resource owns every promise. It retries as
 * OTLP/HTTP and the OTel exporters do: after a retry answer no send starts until the wait ends.
 */
export const queue = resource({
  label: "telemetry.queue",
  target: "scope",
  depends: {
    side: telemetrySide,
    health: exportHealth.controller,
    delivery,
    console: consoleOutput,
  },
  factory: ({ side, health, delivery, console }, ctx) => {
    const encoder = new TextEncoder();
    let records: Telemetry.Record[] = [];
    const browser = side === "browser";
    const batchLimit = browser ? 32_000 : 48_000;
    /** Reserve the JSON envelope and one comma per browser record. */
    const recordLimit = browser ? batchLimit - 24 : batchLimit;
    const frameBytes = browser ? 23 : 0;
    const commaBytes = browser ? 1 : 0;
    const scratch = new Uint8Array(recordLimit + 4);

    const stdout = browser ? null : console;
    let consoleLines: string[] = [];
    let consoleBytes = 0;
    let draining = false;
    let queueBytes = 0;
    let dropped = 0;

    let timer: Promise<void> | undefined;
    let pending: Promise<void> | undefined;
    const stopTimer = new AbortController();
    const stopRequests = new AbortController();
    let state: "open" | "closing" | "closed" = "open";
    let publishing = true;
    /** The last send got a retry answer: its records wait at the head of the queue. */
    let failed = false;
    /** When the wait after a retry answer ends, on `ctx.clock`. */
    let retryAt = 0;
    /** The backoff step: 1 s, twice as long at each retry answer, at most 60 s. */
    let step = 1000;
    let healthDue = false;

    /**
     * One health write per task, with the queue as it is then. A sink can run inside a keyed
     * build a reader started, where a cell write throws `WriteInRead` (ADR 0157, #123).
     */
    const publishHealth = () => {
      healthDue = false;
      if (!publishing) return;

      const previous = health.get();
      health.set(
        previous.kind === "failed"
          ? { ...previous, pending: records.length, dropped }
          : { kind: pending ? "sending" : "queued", pending: records.length, dropped },
      );
    };

    const owned = {
      ingest(batch: Telemetry.Batch) {
        for (let index = 0; index < batch.traces.length; index++) {
          const { side, ...value } = batch.traces[index]!;
          owned.add("trace", side, value);
        }
        for (let index = 0; index < batch.logs.length; index++) {
          const value = batch.logs[index]!;
          owned.add("log", value.side, value);
        }
        if (batch.traces.length + batch.logs.length) owned.publishQueued();
      },
      add(
        kind: Telemetry.Record["kind"],
        side: Telemetry.Side,
        value: Telemetry.SpanBody | Telemetry.Log,
      ) {
        if (state === "closed" || records.length >= 512) {
          dropped++;
          return;
        }

        const json = JSON.stringify(value);
        const { read, written } = encoder.encodeInto(json, scratch);
        const bytes = written + (kind === "trace" ? side.length + 10 : 0);
        const record = { kind, side, json, bytes };

        if (read < json.length || bytes > recordLimit || queueBytes + bytes > 1_048_576) {
          dropped++;
        } else {
          records.push(record);
          queueBytes += bytes;
        }

        return record;
      },
      writeConsole(encoded: Telemetry.Record | undefined, value: Telemetry.Log) {
        if (state === "closed" || consoleLines.length >= 512 || consoleBytes >= 48_000) {
          dropped++;
          return;
        }
        if (!encoded) {
          const json = JSON.stringify(value);
          const size = encoder.encodeInto(json, scratch);
          if (size.read < json.length) {
            dropped++;
            return;
          }
          encoded = { kind: "log", side: value.side, json, bytes: size.written };
        }
        owned.retainConsole(encoded);
      },
      retainConsole(record: Telemetry.Record) {
        if (record.bytes + 1 > 48_000 - consoleBytes) {
          dropped++;
          return;
        }
        consoleLines.push(record.json);
        consoleBytes += record.bytes + 1;
      },
      flushConsole() {
        if (!stdout || stdout.writableNeedDrain || !consoleLines.length) return;
        stdout.write(`${consoleLines.join("\n")}\n`);
        consoleLines = [];
        consoleBytes = 0;
      },
      publishQueued() {
        if (publishing && !healthDue) {
          healthDue = true;
          queueMicrotask(publishHealth);
        }
        if (
          state === "open" &&
          (records.length >= 64 || queueBytes >= batchLimit) &&
          !owned.waiting()
        ) {
          draining = true;
          pending ??= owned.flush();
        }
      },
      /** Every second, or when a retry's wait ends if that is later. */
      start(flush: () => Promise<void>) {
        if (side !== "ssr") {
          timer = Promise.resolve().then(async () => {
            while (!stopTimer.signal.aborted) {
              const left = retryAt - ctx.clock.currentTimeMillis();
              try {
                await ctx.clock.sleep(failed && left > 0 ? left : 1000, stopTimer.signal);
              } catch (error) {
                if (!stopTimer.signal.aborted) throw error;
                return;
              }
              if (!stopTimer.signal.aborted) await flush();
            }
          });
        }
      },
      takeBatch() {
        let bytes = frameBytes;
        const retained: typeof records = [];
        for (const record of records.slice(0, 64)) {
          const size = record.bytes + commaBytes;
          if (bytes + size > batchLimit) continue;
          bytes += size;
          retained.push(record);
        }
        return retained;
      },
      /** Sends nothing while a retry's wait runs; a close still makes its last try. */
      flush(): Promise<void> {
        if ((!records.length || (state === "open" && owned.waiting())) && !pending) {
          owned.flushConsole();
          return Promise.resolve();
        }
        return (pending ??= Promise.resolve().then(async () => {
          try {
            do {
              owned.flushConsole();
              if (!records.length || stopRequests.signal.aborted) return;
              await owned.sendBatch();
            } while (draining && records.length && !failed);
          } finally {
            pending = undefined;
            draining = false;
          }
        }));
      },
      async sendBatch() {
        const retained = owned.takeBatch();
        if (publishing) health.set({ kind: "sending", pending: records.length, dropped: dropped });

        const request = new AbortController();
        const deadline = new AbortController();
        const alarm = Promise.resolve().then(async () => {
          try {
            await ctx.clock.sleep(750, deadline.signal);
            request.abort(abortReasons.timeout);
          } catch (error) {
            if (!deadline.signal.aborted) throw error;
          }
        });

        let result: Telemetry.Delivery;
        try {
          result = await delivery.send(
            retained,
            AbortSignal.any([request.signal, stopRequests.signal]),
          );
        } finally {
          deadline.abort(abortReasons.done);
          await alarm;
        }

        owned.release(retained, result);
        owned.backoff(result);

        if (publishing) {
          health.set(
            !failed
              ? {
                  kind: records.length ? "queued" : "idle",
                  pending: records.length,
                  dropped: dropped,
                }
              : {
                  kind: "failed",
                  failure: "Telemetry storage did not accept the batch",
                  pending: records.length,
                  dropped: dropped,
                },
          );
        }
      },
      /** Takes the records a kind answered out of the queue; refused ones count in `dropped`. */
      release(retained: Telemetry.Record[], result: Telemetry.Delivery) {
        const answered = new Set<Telemetry.Record>();
        for (const record of retained) {
          const answer = record.kind === "trace" ? result.traces : result.logs;
          if (answer.kind === "retry") continue;
          answered.add(record);
          queueBytes -= record.bytes;
          if (answer.kind === "refused") dropped++;
        }
        records = records.filter((record) => !answered.has(record));
      },
      /** Read only once a send is due, so the clock costs a span nothing while sends go through. */
      waiting() {
        return failed && ctx.clock.currentTimeMillis() < retryAt;
      },
      /**
       * Sets the wait after a retry answer: the step with jitter (half the step to all of it), or
       * the longest `Retry-After` when that is longer; at most 60 s. A floor of the step keeps a
       * `Retry-After` of 0 or a past date from sending back to back, as OTel's Go exporter does
       * ("the greater of the backoff or throttle delay"). No retry answer resets the step.
       */
      backoff(result: Telemetry.Delivery) {
        const answers = [result.traces, result.logs];
        failed = answers.some((answer) => answer.kind === "retry");
        if (!failed) {
          step = 1000;
          return;
        }

        const jittered = step / 2 + (ctx.random.next() * step) / 2;
        const wait = Math.max(
          jittered,
          ...answers.map((answer) => (answer.kind === "retry" ? (answer.wait ?? 0) : 0)),
        );
        retryAt = ctx.clock.currentTimeMillis() + Math.min(wait, 60_000);
        step = Math.min(step * 2, 60_000);
      },
      /** The extension can write final data; a forced defer runs after its data owner is sealed. */
      async close(publishFinal: boolean) {
        if (state !== "open") return;

        state = "closing";
        publishing = false;
        stopTimer.abort(abortReasons.closed);

        const deadline = new AbortController();
        const alarm = Promise.resolve().then(async () => {
          try {
            await ctx.clock.sleep(1500, deadline.signal);
            stopRequests.abort(abortReasons.timeout);
          } catch (error) {
            if (!deadline.signal.aborted) throw error;
          }
        });

        try {
          await timer;
          if (pending) await pending;
          while (records.length && !stopRequests.signal.aborted) {
            await owned.flush();
            if (failed) break;
          }
        } finally {
          state = "closed";
          stopRequests.abort(abortReasons.closed);
          deadline.abort(abortReasons.done);
          await alarm;

          owned.flushConsole();
          dropped += records.length + consoleLines.length;
          consoleLines = [];
          consoleBytes = 0;
          records = [];
          queueBytes = 0;

          if (publishFinal) {
            health.set(
              failed
                ? {
                    kind: "failed",
                    failure: "Telemetry storage did not accept the batch",
                    pending: 0,
                    dropped,
                  }
                : { kind: "idle", pending: 0, dropped },
            );
          }
        }
      },
    };

    ctx.defer(() => owned.close(!ctx.signal.aborted));
    return owned;
  },
});
