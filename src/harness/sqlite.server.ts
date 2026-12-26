import { Database } from "bun:sqlite";

import { capsule, resource, tag } from "@tinkered/core";
import { z } from "zod/mini";

import type { Alarm, Log, Post, Queue, Timers } from "./slots";
import { pieceShape } from "./work";

// The three slots on SQLite, for one server. They can share one file; each still works alone.

/** `:memory:` keeps nothing past the process. */
const file = tag<string>({ label: "sqlite.file", default: ":memory:" });

const db = resource({
  label: "sqlite.db",
  depends: { file },
  factory: ({ file }, { defer }) => {
    const db = new Database(file, { create: true });
    defer(() => db.close());
    // WAL with NORMAL keeps every line when the process dies; a power cut can lose the last ones.
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000");
    return db;
  },
});

const stateRow = z.nullable(z.object({ rev: z.number(), state: z.string() }));

const eventRow = z.object({
  body: z.string(),
  thread: z.string(),
  seq: z.number(),
  at: z.number(),
});

const postRow = z.object({ key: z.string(), rev: z.number(), job: z.string() });

const log = resource({
  label: "sqlite.log",
  depends: { db },
  factory: ({ db }): Log => {
    db.exec(`CREATE TABLE IF NOT EXISTS events (
      thread TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL,
      body TEXT NOT NULL, PRIMARY KEY (thread, seq)) WITHOUT ROWID`);
    db.exec(`CREATE TABLE IF NOT EXISTS states (
      thread TEXT PRIMARY KEY, rev INTEGER NOT NULL, state TEXT NOT NULL) WITHOUT ROWID`);
    db.exec(`CREATE TABLE IF NOT EXISTS sessions (
      thread TEXT NOT NULL, session TEXT NOT NULL, part TEXT NOT NULL, at INTEGER NOT NULL,
      text TEXT NOT NULL, PRIMARY KEY (thread, session, part, at)) WITHOUT ROWID`);
    db.exec(`CREATE TABLE IF NOT EXISTS jobs (
      key TEXT PRIMARY KEY, rev INTEGER NOT NULL, sent INTEGER NOT NULL, job TEXT NOT NULL)`);
    const state = db.query("SELECT rev, state FROM states WHERE thread = ?");
    const first = db.query("INSERT INTO states VALUES ($thread, 1, $state) ON CONFLICT DO NOTHING");
    const next = db.query(`UPDATE states SET rev = rev + 1, state = $state
      WHERE thread = $thread AND rev = $rev`);
    const line = db.query("INSERT INTO events VALUES ($thread, $seq, $at, $kind, $body)");
    const lines = db.query("SELECT * FROM events WHERE thread = ? AND seq > ? ORDER BY seq");
    const put = db.query(`INSERT INTO jobs VALUES ($key, 1, 0, $job)
      ON CONFLICT DO UPDATE SET rev = rev + 1, sent = 0, job = $job`);
    const over = db.query("DELETE FROM jobs WHERE key = ?");
    const unsent = db.query("SELECT key, rev, job FROM jobs WHERE sent = 0 ORDER BY rowid LIMIT ?");
    const sent = db.query("UPDATE jobs SET sent = 1 WHERE key = $key AND rev = $rev");
    const cut = db.query(`DELETE FROM sessions
      WHERE thread = $thread AND session = $session AND part = $part AND at >= $at`);
    const save = db.query("INSERT INTO sessions VALUES ($thread, $session, $part, $at, $text)");
    const pieces = db.query(`SELECT part, at, text FROM sessions
      WHERE thread = $thread AND session = $session AND (part, at) > ($part, $at)
      ORDER BY part, at LIMIT $most`);

    const commit = db.transaction((change: Parameters<Log["commit"]>[0]) => {
      const { thread, rev, piece } = change;
      const $state = JSON.stringify(change.state);
      const { changes } = rev
        ? next.run({ $thread: thread, $rev: rev, $state })
        : first.run({ $thread: thread, $state });
      if (!changes) return false;

      for (const { seq, at, body } of change.lines) {
        const $body = JSON.stringify(body);
        line.run({ $thread: thread, $seq: seq, $at: at, $kind: body.kind, $body });
      }
      for (const { key, job } of change.put) put.run({ $key: key, $job: JSON.stringify(job) });
      for (const key of change.over) over.run(key);
      if (!piece) return true;

      const { session, part, at, text } = piece;
      const place = { $thread: thread, $session: session, $part: part, $at: at };
      cut.run(place);
      // As JSON, so half of a character at a cut stays as it is.
      save.run({ ...place, $text: JSON.stringify(text) });
      return true;
    });

    return {
      load: async (thread) => {
        const row = stateRow.parse(state.get(thread));
        return row ? { rev: row.rev, state: JSON.parse(row.state) } : undefined;
      },
      commit: async (change) => commit.immediate(change),
      read: async ({ thread, after }) =>
        lines.all(thread, after).map((each) => {
          const row = eventRow.parse(each);
          return { ...row, body: JSON.parse(row.body) };
        }),
      pieces: async ({ thread, session, after, most }) =>
        pieces
          .all({
            $thread: thread,
            $session: session,
            $part: after.part,
            $at: after.at,
            $most: most,
          })
          .map((each) => {
            const { text, ...place } = pieceShape.parse(each);
            return { ...place, text: z.string().parse(JSON.parse(text)) };
          }),
      outbox: async (most) =>
        unsent.all(most).map((each): Post => {
          const { job, ...row } = postRow.parse(each);
          return { ...row, job: JSON.parse(job) };
        }),
      sent: async (posts) => {
        for (const { key, rev } of posts) sent.run({ $key: key, $rev: rev });
      },
      again: async () => {
        db.run("UPDATE jobs SET sent = 0");
      },
    };
  },
});

const itemRow = z.nullable(
  z.object({ thread: z.string(), receipt: z.nullable(z.string()), until: z.number() }),
);

const nextRow = z.object({ at: z.nullable(z.number()) });

const queue = resource({
  label: "sqlite.queue",
  depends: { db },
  factory: ({ db }, { clock, random }): Queue => {
    // `place` is the order. A row with a receipt is held until `until`. `again`: pushed meanwhile.
    db.exec(`CREATE TABLE IF NOT EXISTS queue (
      thread TEXT PRIMARY KEY, agent TEXT NOT NULL, place INTEGER NOT NULL, holder TEXT,
      receipt TEXT, until INTEGER NOT NULL DEFAULT 0, again INTEGER NOT NULL DEFAULT 0)`);
    const last = "(SELECT coalesce(max(place), 0) + 1 FROM queue)";
    const push =
      db.query(`INSERT INTO queue (thread, agent, place) VALUES ($thread, $agent, ${last})
      ON CONFLICT DO UPDATE SET agent = $agent, again = receipt IS NOT NULL`);
    const free = db.query(`SELECT thread, receipt, until FROM queue
      WHERE until <= $now AND agent IN (SELECT value FROM json_each($agents))
      ORDER BY place LIMIT 1`);
    const hold = db.query(`UPDATE queue SET holder = $holder, receipt = $receipt, until = $until,
      again = 0 WHERE thread = $thread`);
    const next = db.query("SELECT min(until) AS at FROM queue WHERE until > ?");
    const mine = "thread = $thread AND receipt = $receipt";
    const keep = db.query(`UPDATE queue SET until = $until WHERE ${mine}`);
    const held = db.query(`SELECT 1 FROM queue WHERE ${mine} AND until > $now`);
    const back = db.query(`UPDATE queue SET holder = NULL, receipt = NULL, until = 0, again = 0,
      place = ${last} WHERE ${mine} AND (again OR $again)`);
    const drop = db.query(`DELETE FROM queue WHERE ${mine}`);
    const release = db.query("UPDATE queue SET until = min(until, $now) WHERE holder = $holder");

    const take = db.transaction((by: Parameters<Queue["take"]>[0]) => {
      const now = clock.currentTimeMillis();
      const row = itemRow.parse(free.get({ $now: now, $agents: JSON.stringify(by.agents) }));
      if (!row) {
        const { at } = nextRow.parse(next.get(now));
        return { kind: "none" as const, next: at === null ? undefined : at - now };
      }

      const { thread } = row;
      const receipt = random.uuid();
      hold.run({ $thread: thread, $holder: by.holder, $receipt: receipt, $until: now + by.ms });
      const lapsed = row.receipt === null ? undefined : now - row.until;
      return { kind: "item" as const, thread, receipt, lapsed };
    });
    const done = db.transaction(({ thread, receipt, again }: Parameters<Queue["done"]>[0]) => {
      const one = { $thread: thread, $receipt: receipt };
      if (!back.run({ ...one, $again: again }).changes) drop.run(one);
    });

    return {
      push: async ({ thread, agent }) => {
        push.run({ $thread: thread, $agent: agent });
      },
      take: async (by) => take.immediate(by),
      keep: async ({ thread, receipt, ms }) => {
        const until = clock.currentTimeMillis() + ms;
        return keep.run({ $thread: thread, $receipt: receipt, $until: until }).changes > 0;
      },
      held: async ({ thread, receipt }) => {
        const now = clock.currentTimeMillis();
        return held.get({ $thread: thread, $receipt: receipt, $now: now }) !== null;
      },
      done: async (hold) => done.immediate(hold),
      release: async (holder) => {
        release.run({ $holder: holder, $now: clock.currentTimeMillis() });
      },
    };
  },
});

const alarmRow = z.object({ thread: z.string(), id: z.string() });

const timers = resource({
  label: "sqlite.timers",
  depends: { db },
  factory: ({ db }, { clock }): Timers => {
    db.exec(`CREATE TABLE IF NOT EXISTS alarms (
      thread TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (thread, id))`);
    const set = db.query("INSERT INTO alarms VALUES ($thread, $id, $at) ON CONFLICT DO NOTHING");
    const due = db.query("SELECT thread, id FROM alarms WHERE at <= ? ORDER BY at LIMIT ?");
    const next = db.query("SELECT min(at) AS at FROM alarms WHERE at > ?");
    const drop = db.query("DELETE FROM alarms WHERE thread = ? AND id = ?");

    return {
      set: async ({ thread, id, at }) => {
        set.run({ $thread: thread, $id: id, $at: at });
      },
      due: async (most) => {
        const now = clock.currentTimeMillis();
        const { at } = nextRow.parse(next.get(now));
        return {
          due: due.all(now, most).map((each): Alarm => alarmRow.parse(each)),
          next: at === null ? undefined : at - now,
        };
      },
      drop: async ({ thread, id }) => {
        drop.run(thread, id);
      },
    };
  },
});

export const sqlite = capsule({
  label: "sqlite",
  config: { file },
  exports: { log, queue, timers },
});
