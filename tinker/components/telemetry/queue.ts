import { resource } from "@tinkered/core";

import { abortReasons } from "~/components/errors";

import { consoleOutput } from "./console";
import { delivery } from "./delivery";
import { exportHealth } from "./health";
import type { Telemetry } from "./records";
import { pageHide, telemetrySide } from "./settings";

/**
 * Retains records within count and byte bounds; this resource owns every promise. It retries as
 * OTLP/HTTP and the OTel exporters do: after a retry answer no send starts until the wait ends.
 * In a tab it batches as OTel's browser batch processor does (ADR 0206): a 5 s timer, a next send
 * at once only while a full batch waits, and all it holds when the page is hidden.
 */
export const queue = resource({
  label: "telemetry.queue",
  target: "scope",
  depends: {
    side: telemetrySide,
    health: exportHealth.controller,
    delivery,
    console: consoleOutput,
    hide: pageHide,
  },
  factory: ({ side, health, delivery, console, hide }, ctx) => {
    const encoder = new TextEncoder();
    let records: Telemetry.Record[] = [];
    const browser = side === "browser";
    const batchLimit = browser ? 32_000 : 48_000;
    /** Reserve the JSON envelope and one comma per browser record. */
    const recordLimit = browser ? batchLimit - 24 : batchLimit;
    const frameBytes = browser ? 23 : 0;
    const commaBytes = browser ? 1 : 0;
    const scratch = new Uint8Array(recordLimit + 4);
    const interval = browser ? 5000 : 1000;

    const stdout = browser ? null : console;
    let consoleLines: string[] = [];
    let consoleBytes = 0;
    let draining = false;
    let queueBytes = 0;
    let dropped = 0;

    let timer: Promise<void> | undefined;
    let pending: Promise<void> | undefined;
    /** A hide's second send, beside `pending`: only a tab has one (ADR 0206 d3). */
    let second: Promise<void> | undefined;
    /** The records in a request now: no other request takes them. */
    const taken = new Set<Telemetry.Record>();
    /** The bytes of the records in `taken`. */
    let takenBytes = 0;
    /** What a hide still owes: the records no request held at the hide (ADR 0206 d3, d4). */
    let owed = 0;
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
    /** How many requests have started; each request's number is its place in this count. */
    let requests = 0;
    /** `requests` when the last retry answer came: an older request cannot end its wait. */
    let failedAt = 0;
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
          : { kind: pending || second ? "sending" : "queued", pending: records.length, dropped },
      );
    };

    const freeFirst = () => {
      pending = undefined;
      draining = false;
    };
    const freeSecond = () => {
      second = undefined;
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
        if (state === "open" && owned.full() && !owned.waiting()) {
          draining = true;
          pending ??= owned.flush();
        }
      },
      /**
       * Every 5 s in a tab and every second elsewhere (ADR 0206 d1), or when a retry's wait ends
       * if that is later. A tab also sends when its page is hidden, until close.
       */
      start(flush: () => Promise<void>) {
        if (browser) hide(() => owned.hidden(), stopTimer.signal);
        if (side !== "ssr") {
          timer = Promise.resolve().then(async () => {
            while (!stopTimer.signal.aborted) {
              const left = retryAt - ctx.clock.currentTimeMillis();
              try {
                await ctx.clock.sleep(failed && left > 0 ? left : interval, stopTimer.signal);
              } catch (error) {
                if (!stopTimer.signal.aborted) throw error;
                return;
              }
              if (!stopTimer.signal.aborted) await flush();
            }
          });
        }
      },
      /** Of the first 64 records no request holds, the ones within the byte limit, now taken. */
      takeBatch() {
        let bytes = frameBytes;
        let seen = 0;
        const retained: typeof records = [];
        for (let index = 0; index < records.length && seen < 64; index++) {
          const record = records[index]!;
          if (taken.has(record)) continue;
          seen++;

          const size = record.bytes + commaBytes;
          if (bytes + size > batchLimit) continue;

          bytes += size;
          retained.push(record);
          taken.add(record);
          takenBytes += record.bytes;
        }

        owed = Math.max(owed - retained.length, 0);
        return retained;
      },
      /**
       * A full batch waits: 64 records, or the byte limit. In a tab the records a request holds
       * do not count (ADR 0206 d2); a server side counts them, as before (d9).
       */
      full() {
        if (!browser) return records.length >= 64 || queueBytes >= batchLimit;
        return records.length - taken.size >= 64 || queueBytes - takenBytes >= batchLimit;
      },
      /** Sends nothing while a retry's wait runs; a close still makes its last try. */
      flush(): Promise<void> {
        if ((!records.length || (state === "open" && owned.waiting())) && !pending) {
          owned.flushConsole();
          return Promise.resolve();
        }
        return (pending ??= owned.loop(false, freeFirst));
      },
      /**
       * The page is hidden (ADR 0206 d3, d4, d7): a tab sends all it holds, two requests at
       * once. The second starts with no wait for the first answer, as an unload gives none. A
       * send that already runs is one of the two; none starts during a retry's wait.
       */
      hidden() {
        if (state !== "open" || owned.waiting() || records.length === taken.size) return;

        owed = records.length - taken.size;
        pending ??= owned.loop(true, freeFirst);
        second ??= owned.loop(true, freeSecond);
      },
      /** One send loop; `free` empties its slot when it ends. Close awaits each slot. */
      loop(all: boolean, free: () => void) {
        return Promise.resolve().then(async () => {
          try {
            await owned.drain(all);
          } finally {
            free();
          }
        });
      },
      /** Sends a batch, then the next ones at once while `more` says so. */
      async drain(all: boolean) {
        do {
          owned.flushConsole();
          if (records.length === taken.size || stopRequests.signal.aborted) return;
          await owned.sendBatch();
        } while (records.length > taken.size && !failed && owned.more(all));
      },
      /**
       * A next send starts at once while a hide's loop is owed records, as OTel's `_flushAll`
       * counts its batches at the call; a full batch waits in a tab (ADR 0206 d2); or a burst
       * filled a server side's batch. A record queued after a hide waits like any other.
       */
      more(all: boolean) {
        return (all && owed > 0) || (browser ? owned.full() : draining);
      },
      async sendBatch() {
        const retained = owned.takeBatch();
        const id = ++requests;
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
        owned.backoff(result, id);

        if (publishing) {
          health.set(
            !failed
              ? {
                  kind: taken.size ? "sending" : records.length ? "queued" : "idle",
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
          taken.delete(record);
          takenBytes -= record.bytes;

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
       * ("the greater of the backoff or throttle delay"). No retry answer resets the step and
       * ends the wait, unless request `id` started before the last retry answer: with two
       * requests after a hide, the older one's accept says nothing about the storage now.
       */
      backoff(result: Telemetry.Delivery, id: number) {
        const answers = [result.traces, result.logs];
        if (!answers.some((answer) => answer.kind === "retry")) {
          if (id > failedAt) {
            failed = false;
            step = 1000;
          }
          return;
        }

        failed = true;
        failedAt = requests;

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
          await Promise.all([pending, second]);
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
