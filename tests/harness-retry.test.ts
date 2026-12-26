import { Database } from "bun:sqlite";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { exits } from "@tinkered/cli/test";
import { createScope } from "@tinkered/core";
import { makeTestClock, makeTestRandom } from "@tinkered/core/testing";
import { afterEach, expect, test } from "vite-plus/test";

import type { Work } from "@/harness/contract";
import { harness } from "@/harness/harness.server";
import { journal } from "@/harness/journal.server";
import type { Lease } from "@/harness/work";

// What waits for its time, on a clock that the test moves: a failed turn, and words for later.

const closers: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

async function boot({ file = ":memory:", now = 1000 } = {}) {
  const clock = makeTestClock({ now });
  const main = harness({ names: ["tinker", "other"], leaseMs: 1000, waitMs: 5000 });
  const server = await createScope({
    clock,
    random: makeTestRandom({ seed: now }),
    capsules: [exits({ file: process.env.TINKER_EXITS }), journal({ file }), main],
  }).ready;
  closers.push(() => server.close());

  const counts = new Map<number, number>();
  const live = {
    clock,
    server,
    send: (text: string, after?: number, agent?: string) =>
      server.run(main.send, { input: { thread: "t", text, after, agent } }),
    take: () => server.run(main.take, { input: { consumer: "a", agents: ["tinker", "other"] } }),
    /** A take that must get the thread, at once. */
    hold: async () => {
      const got = await live.take();
      if (got.kind !== "lease") throw new Error("no thread was free");
      return got.lease;
    },
    tell: (lease: Lease, ...lines: Work[]) => {
      const count = (counts.get(lease.number) ?? 0) + 1;
      counts.set(lease.number, count);
      return server.run(main.tell, { input: { lease, count, lines } });
    },
    leave: (lease: Lease) => server.run(main.leave, { input: { lease } }),
    end: (id: string, how: "now" | "drop") =>
      server.run(main.endWait, { input: { thread: "t", id, how } }),
    get lines() {
      return server.run(journal.read, { input: { thread: "t", after: 0 } }).map(({ body }) => body);
    },
    get view() {
      return server.run(journal.view, { input: { thread: "t" } });
    },
    /** One try that fails: the turn waits, and no one holds it. */
    fail: async (after?: number, leaves = true) => {
      const lease = await live.hold();
      if (!live.view.turn || live.view.turn.end) await live.tell(lease, open);
      await live.tell(lease, { kind: "turn.fault", turn: "1", note: "The model is full.", after });
      if (leaves) await live.leave(lease);
      return (live.view.turn?.wait?.at ?? 0) - clock.currentTimeMillis();
    },
  };
  return live;
}

const open = { kind: "turn.open" as const, turn: "1", agent: "tinker" };

/** A take that waits, and what it has so far. */
const watched = (take: Promise<{ kind: string }>) => {
  const seen: { kind?: string } = {};
  void take.then(({ kind }) => (seen.kind = kind));
  return async () => {
    await new Promise((r) => setTimeout(r, 20));
    return seen.kind;
  };
};

test("each failure waits two times as long; the fifth ends the turn", async () => {
  const live = await boot();
  live.send("Hi");
  const waits: number[] = [];
  for (let n = 1; n < 5; n += 1) {
    waits.push(await live.fail());
    expect(live.view.turn).toMatchObject({ note: "The model is full.", wait: { tries: n, of: 5 } });
    live.clock.advance(waits.at(-1) ?? 0);
  }
  for (const [n, wait] of waits.entries()) {
    expect(wait).toBeGreaterThanOrEqual(5000 * 2 ** n);
    expect(wait).toBeLessThanOrEqual(10_000 * 2 ** n);
  }

  await live.fail();
  expect(live.view.turn).toMatchObject({
    end: "failed",
    note: "The model is full. It failed 5 times.",
  });
  const waiting = watched(live.take());
  live.clock.advance(5000);
  expect(await waiting()).toBe("none");
});

test("no one gets the turn before its time, and a taker that waits gets it then", async () => {
  const live = await boot();
  live.send("Hi");
  const wait = await live.fail(300_000);
  expect(wait).toBeGreaterThanOrEqual(305_000);
  live.clock.advance(wait - 1000);

  const got = watched(live.take());
  live.clock.advance(999);
  expect(await got()).toBeUndefined();
  live.clock.advance(1);
  expect(await got()).toBe("lease");
  expect(live.view.turn).toEqual({ id: "1", agent: "tinker" });
});

test("a consumer that goes away right after the failure does not hold the turn longer", async () => {
  const live = await boot();
  live.send("Hi");
  await live.fail(3_600_000, false);
  live.end("1", "now");

  await live.hold();
  expect(live.lines.filter(({ kind }) => kind === "turn.fault")).toHaveLength(1);
});

test("a try that ran for ten minutes starts the count again", async () => {
  const live = await boot();
  live.send("Hi");
  live.clock.advance(await live.fail());

  const lease = await live.hold();
  live.clock.advance(600_000);
  await live.tell(lease, { kind: "turn.fault", turn: "1", note: "Full." });
  expect(live.view.turn?.wait).toMatchObject({ tries: 1 });
});

test("a turn that ends each consumer is over at the fifth; a thread given back is no failure", async () => {
  const live = await boot();
  live.send("Hi");
  await live.leave(await live.hold());
  await live.tell(await live.hold(), open);
  for (let n = 1; n < 5; n += 1) {
    live.clock.advance(1000);
    await live.hold();
  }
  expect(live.lines.filter(({ kind }) => kind === "turn.fault")).toHaveLength(4);
  expect(live.view.turn?.end).toBeUndefined();

  // Words that came while no one was there start the next turn.
  live.clock.advance(1000);
  live.send("Next");
  const lease = await live.hold();
  expect(live.view.turn).toMatchObject({
    end: "failed",
    note: "The consumer a stopped in the turn. It failed 5 times.",
  });
  await live.leave(lease);
  live.send("Once more");
  await live.tell(await live.hold(), { ...open, turn: "2" });
  expect(live.view.turn).toEqual({ id: "2", agent: "tinker" });
});

test("a person ends a wait: the turn goes on now, or stops; then there is no wait to end", async () => {
  const live = await boot();
  live.send("Hi");
  expect(live.end("1", "now")).toEqual({ kind: "gone" });
  await live.fail(3_600_000);
  expect(live.end("1", "now")).toEqual({ kind: "done" });
  await live.fail(3_600_000);
  expect(live.view.turn?.wait).toMatchObject({ tries: 2 });

  live.send("Use the other one", undefined, "other");
  expect(live.end("1", "drop")).toEqual({ kind: "done" });
  expect(live.view.turn).toMatchObject({ end: "cut", note: "The person stopped it." });
  expect(live.end("1", "drop")).toEqual({ kind: "gone" });
  // The words that came after the failure are the next turn's.
  expect(await live.take()).toMatchObject({ kind: "lease", agent: "other" });
});

test("words for later go out at their time, now, or not at all", async () => {
  const live = await boot();
  live.send("In an hour", 3_600_000, "other");
  live.send("In two hours", 7_200_000);
  live.send("Never", 7_200_000);
  const [, second, third] = live.view.timers;
  expect(live.view.timers.map(({ at, text }) => [at, text])).toEqual([
    [3_601_000, "In an hour"],
    [7_201_000, "In two hours"],
    [7_201_000, "Never"],
  ]);

  live.clock.advance(3_599_000);
  const got = watched(live.take());
  expect(await got()).toBeUndefined();
  live.clock.advance(1000);
  expect(await got()).toBe("lease");
  expect(live.view.items).toMatchObject([{ kind: "user", text: "In an hour" }]);
  expect(live.view.agent).toBe("other");

  expect(live.end(second?.id ?? "", "now")).toEqual({ kind: "done" });
  expect(live.end(third?.id ?? "", "drop")).toEqual({ kind: "done" });
  expect(live.end(third?.id ?? "", "now")).toEqual({ kind: "gone" });
  expect(live.view.timers).toEqual([]);
  expect(live.view.items.map((i) => i.kind === "user" && i.text)).toEqual([
    "In an hour",
    "In two hours",
  ]);
});

test("a restart loses no wait and no timer", async () => {
  const file = join(await mkdtemp(join(tmpdir(), "harness-")), "log.db");
  const first = await boot({ file });
  first.send("Hi");
  const wait = await first.fail();
  first.send("Later", wait + 1000);
  await first.server.close();

  const second = await boot({ file, now: 1000 + wait - 1 });
  const got = watched(second.take());
  expect(await got()).toBeUndefined();
  second.clock.advance(1);
  expect(await got()).toBe("lease");
  second.clock.advance(1000);
  await second.hold();
  expect(second.view.items.at(-1)).toMatchObject({ text: "Later" });
  expect(second.view.turn).toMatchObject({ id: "1" });
});

test("a log from before the timers opens, and its open turn goes on", async () => {
  const file = join(await mkdtemp(join(tmpdir(), "harness-")), "log.db");
  const old = new Database(file, { create: true });
  old.exec(`CREATE TABLE threads (
    thread TEXT PRIMARY KEY, agent TEXT, doing TEXT, said INTEGER NOT NULL DEFAULT 0,
    through INTEGER NOT NULL DEFAULT 0, lease INTEGER NOT NULL DEFAULT 0, consumer TEXT,
    until INTEGER NOT NULL DEFAULT 0, told INTEGER NOT NULL DEFAULT 0,
    seq INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID`);
  old.exec("INSERT INTO threads VALUES ('t', NULL, 'tinker', 1, 0, 3, 'a', 500, 0, 0)");
  old.close();

  const live = await boot({ file });
  expect(await live.hold()).toEqual({ thread: "t", number: 4 });
});
