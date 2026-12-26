import { Database } from "bun:sqlite";

import { capsule, data, operation, resource, tag } from "@tinkered/core";
import { z } from "zod/mini";

import { bodyShape, eventShape } from "./contract";
import { emptyView, fold } from "./view";

// The durable part: one append-only log per thread, in SQLite. A write is on disk before anyone
// hears of it, so what a reader saw is still there after a crash. A consumer in another process
// has a copy in memory, which the server's log fills.

/** The log's file; `:memory:` keeps nothing past the process. */
const file = tag<string>({ label: "journal.file", default: ":memory:" });

/** What a thread's row has about a turn that failed: its id, when this try began, the time before
 * which no one gets the thread, and how many tries failed. */
const laterColumns = {
  turn: "TEXT",
  since: "INTEGER NOT NULL DEFAULT 0",
  ready: "INTEGER NOT NULL DEFAULT 0",
  tries: "INTEGER NOT NULL DEFAULT 0",
};

const store = resource({
  label: "journal.store",
  depends: { file },
  factory: ({ file }, { defer }) => {
    const db = new Database(file, { create: true });
    defer(() => db.close());
    // WAL with NORMAL keeps every line when the process dies; a power cut can lose the last ones.
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL");
    db.exec(`CREATE TABLE IF NOT EXISTS events (
      thread TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL,
      body TEXT NOT NULL, PRIMARY KEY (thread, seq)) WITHOUT ROWID`);

    // One row a thread: what the log says about its work, and who holds it. A line and its row
    // change in one transaction. `lease` only grows, so an old holder is known by its number.
    // `until` is 0 for a thread that was given back, so any other one in the past is of a consumer
    // that went away. `ready` is the time before which no one gets the thread; a grant clears it.
    db.exec(`CREATE TABLE IF NOT EXISTS threads (
      thread TEXT PRIMARY KEY, agent TEXT, doing TEXT, said INTEGER NOT NULL DEFAULT 0,
      through INTEGER NOT NULL DEFAULT 0, lease INTEGER NOT NULL DEFAULT 0, consumer TEXT,
      until INTEGER NOT NULL DEFAULT 0, told INTEGER NOT NULL DEFAULT 0,
      seq INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID`);
    // Columns that came later. A file from before gets them here.
    const has = new Set(db.query("SELECT name FROM pragma_table_info('threads')").values().flat());
    for (const [name, type] of Object.entries(laterColumns)) {
      if (!has.has(name)) db.exec(`ALTER TABLE threads ADD COLUMN ${name} ${type}`);
    }
    // Words for later: the timers that the log has set and not ended.
    db.exec(`CREATE TABLE IF NOT EXISTS timers (
      thread TEXT NOT NULL, timer TEXT NOT NULL, at INTEGER NOT NULL, text TEXT NOT NULL,
      agent TEXT, PRIMARY KEY (thread, timer)) WITHOUT ROWID`);
    // An outside agent's own session, as the agent wrote it. No page reads it, so it is not on the
    // log: another consumer needs it to go on.
    db.exec(`CREATE TABLE IF NOT EXISTS sessions (
      thread TEXT NOT NULL, session TEXT NOT NULL, part TEXT NOT NULL, at INTEGER NOT NULL,
      text TEXT NOT NULL, PRIMARY KEY (thread, session, part, at)) WITHOUT ROWID`);
    // The key that each lease has for the model's door, hashed. The next grant takes its place.
    db.exec(`CREATE TABLE IF NOT EXISTS keys (
      thread TEXT PRIMARY KEY, lease INTEGER NOT NULL, hash TEXT NOT NULL UNIQUE) WITHOUT ROWID`);
    // A thread has work when a turn is open, or when no turn took its last submission.
    const due = "(doing IS NOT NULL OR said > through)";

    return {
      atomic: <T>(change: () => T) => db.transaction(change).immediate(),
      add: db.query(`INSERT INTO events
        SELECT $thread, coalesce(max(seq), 0) + 1, $at, $kind, $body
        FROM events WHERE thread = $thread RETURNING seq`),
      copy: db.query(`INSERT OR IGNORE INTO events VALUES ($thread, $seq, $at, $kind, $body)`),
      after: db.query("SELECT * FROM events WHERE thread = $thread AND seq > $after ORDER BY seq"),
      said: db.query(`INSERT INTO threads (thread, agent, said) VALUES ($thread, $agent, $seq)
        ON CONFLICT DO UPDATE SET agent = coalesce($agent, agent), said = $seq`),
      opened: db.query("UPDATE threads SET doing = $agent, turn = $turn WHERE thread = $thread"),
      closed: db.query(`UPDATE threads SET doing = NULL, turn = NULL, through = $through,
        ready = 0, tries = 0 WHERE thread = $thread`),
      /** The lease ends with the line: the word of its consumer that it leaves can get lost. */
      waits: db.query("UPDATE threads SET ready = $at, until = 0 WHERE thread = $thread"),
      tried: db.query("SELECT tries, since, until FROM threads WHERE thread = $thread"),
      count: db.query("UPDATE threads SET tries = $tries WHERE thread = $thread"),
      /** A turn that waits for its next try, with its last wait and its last failure. */
      waiting: db.query(`SELECT body ->> 'tries' AS tries, body ->> 'of' AS of, (
          SELECT max(seq) FROM events WHERE thread = $thread AND kind = 'turn.fault') AS through
        FROM threads JOIN events USING (thread)
        WHERE thread = $thread AND turn = $turn AND ready > 0 AND kind = 'turn.wait'
        ORDER BY events.seq DESC LIMIT 1`),
      setTimer: db.query("INSERT INTO timers VALUES ($thread, $timer, $at, $text, $agent)"),
      endTimer: db.query("DELETE FROM timers WHERE thread = $thread AND timer = $timer"),
      timer: db.query("SELECT * FROM timers WHERE thread = $thread AND timer = $timer"),
      dueTimers: db.query("SELECT * FROM timers WHERE at <= $now ORDER BY at"),
      /** The oldest thread with work that no one holds, for one of these agents. A consumer whose
       * lease ran out while its take waited may be frozen: it must ask again for that thread. */
      free: db.query(`SELECT thread, lease, coalesce(doing, agent, $first) AS agent, turn,
          consumer, until > 0 AND ready = 0 AS lapsed, (SELECT max(seq) FROM events
            WHERE thread = threads.thread AND kind = 'taken') AS took FROM threads
        WHERE ${due} AND until <= $now AND ready <= $now
          AND coalesce(doing, agent, $first) IN (SELECT value FROM json_each($agents))
          AND NOT (consumer IS $consumer AND until > $asked)
        ORDER BY said LIMIT 1`),
      /** When the next lease or wait on a thread with work ends, or the next timer. */
      ends: db.query(`SELECT min(at) AS at FROM (
        SELECT max(until, ready) AS at FROM threads WHERE ${due}
        UNION ALL SELECT at FROM timers) WHERE at > $now`),
      grant: db.query(`UPDATE threads SET lease = $lease, consumer = $consumer, until = $until,
        since = $since, ready = 0, told = 0, seq = 0 WHERE thread = $thread`),
      key: db.query(`INSERT INTO keys VALUES ($thread, $lease, $hash)
        ON CONFLICT (thread) DO UPDATE SET lease = $lease, hash = $hash`),
      keyed: db.query(`SELECT until FROM keys JOIN threads USING (thread, lease)
        WHERE hash = $hash`),
      held: db.query("SELECT told, seq FROM threads WHERE thread = $thread AND lease = $lease"),
      extend: db.query(`UPDATE threads SET until = $until
        WHERE thread = $thread AND lease = $lease RETURNING lease`),
      heard: db.query("UPDATE threads SET told = $told, seq = $seq WHERE thread = $thread"),
      cut: db.query(`DELETE FROM sessions
        WHERE thread = $thread AND session = $session AND part = $part AND at >= $at`),
      save: db.query("INSERT INTO sessions VALUES ($thread, $session, $part, $at, $text)"),
      pieces: db.query(`SELECT part, at, text FROM sessions
        WHERE thread = $thread AND session = $session AND (part, at) > ($part, $at)
        ORDER BY part, at`),
      leave: db.query(`UPDATE threads SET until = 0, lease = lease + 1
        WHERE thread = $thread AND lease = $lease RETURNING lease`),
      /** What was held is over, but it was not given back. */
      forget: db.query(`UPDATE threads SET until = min(until, 1), lease = lease + 1
        WHERE consumer = $consumer`),
    };
  },
});

const row = z.object({
  thread: z.string(),
  seq: z.number(),
  at: z.number(),
  body: z.string(),
});

/** The last `seq` of each thread written since the start: a reader waits on it. */
const heads = data({
  label: "journal.heads",
  mode: "keyed",
  parse: z.object({ thread: z.string(), seq: z.number() }),
  key: (head) => ({ thread: head.thread }),
});

/** Changes when a thread can be free with work: a taker that waits looks again. */
const stirs = data({ label: "journal.stirs", initial: 0 });

const noteShape = z.object({ thread: z.string(), seq: z.number(), body: bodyShape });

/** What a line says about words: a submission waits for a turn, or words wait for their time. */
const noteWords = operation({
  label: "journal.noteWords",
  input: noteShape,
  depends: { store },
  run: ({ store }, { input: { thread: $thread, seq: $seq, body } }) => {
    if (body.kind === "user") {
      store.said.run({ $thread, $seq, $agent: body.agent ?? null });
      if (body.timer) store.endTimer.run({ $thread, $timer: body.timer });
    }

    if (body.kind === "timer.set") {
      const { timer: $timer, at: $at, text: $text, agent = null } = body;
      store.setTimer.run({ $thread, $timer, $at, $text, $agent: agent });
    }

    if (body.kind === "timer.off") store.endTimer.run({ $thread, $timer: body.timer });
  },
});

/** What a line says about the thread's turn: it runs, waits, or ended. */
const noteTurn = operation({
  label: "journal.noteTurn",
  input: noteShape,
  depends: { store },
  run: ({ store }, { input: { thread: $thread, body } }) => {
    if (body.kind === "turn.open") {
      store.opened.run({ $thread, $agent: body.agent, $turn: body.turn });
    }

    if (body.kind === "turn.wait") store.waits.run({ $thread, $at: body.at });
    if (body.kind === "turn.close") store.closed.run({ $thread, $through: body.through });
  },
});

const seqRow = z.object({ seq: z.number() });

/** Puts one line on the log. What it says about the thread's work goes with it. */
const append = operation({
  label: "journal.append",
  input: z.object({ thread: z.string(), body: bodyShape }),
  depends: { store, noteWords, noteTurn, heads: heads.atScope.controller },
  run: ({ store, noteWords, noteTurn, heads }, { input: { thread, body }, clock }) => {
    const line = { $thread: thread, $at: clock.currentTimeMillis(), $kind: body.kind };
    const { seq } = store.atomic(() => {
      const added = seqRow.parse(store.add.get({ ...line, $body: JSON.stringify(body) }));
      const input = { thread, seq: added.seq, body };
      noteWords.run({ input });
      noteTurn.run({ input });
      return added;
    });
    heads.set({ thread, seq });
    return seq;
  },
});

/** Puts a line of the server's log on a consumer's copy, under the number it has there. */
const copy = operation({
  label: "journal.copy",
  input: eventShape,
  depends: { store, heads: heads.atScope.controller },
  run: ({ store, heads }, { input: { thread, seq, at, body } }) => {
    const line = { $thread: thread, $seq: seq, $at: at, $kind: body.kind };
    store.copy.run({ ...line, $body: JSON.stringify(body) });
    heads.set({ thread, seq });
  },
});

const read = operation({
  label: "journal.read",
  input: z.object({ thread: z.string(), after: z.number() }),
  depends: { store },
  run: ({ store }, { input: { thread, after } }) =>
    store.after
      .all({ $thread: thread, $after: after })
      .map((each) => row.parse(each))
      .map((line) => eventShape.parse({ ...line, body: JSON.parse(line.body) })),
});

/** Where the thread stands: its whole log, folded. */
const view = operation({
  label: "journal.view",
  input: z.object({ thread: z.string() }),
  depends: { read, fold },
  run: ({ read, fold }, { input: { thread } }) =>
    read
      .run({ input: { thread, after: 0 } })
      .reduce((view, event) => fold.run({ input: { view, event } }), emptyView),
});

/** Waits until the thread has a line past `after`, or until `until` aborts. */
const grown = operation({
  label: "journal.grown",
  input: z.object({
    thread: z.string(),
    after: z.number(),
    until: z.instanceof(AbortSignal),
  }),
  depends: { heads: heads.atScope.controller },
  run: async ({ heads }, { input: { thread, after, until } }) => {
    const head = heads.of({ thread });
    const woken = Promise.withResolvers<void>();
    const look = () => {
      if (until.aborted || (head.get()?.seq ?? 0) > after) woken.resolve();
    };
    const off = head.watch(look);
    until.addEventListener("abort", look, { once: true });
    look();

    await woken.promise;
    off();
    until.removeEventListener("abort", look);
  },
});

/** Waits for the end of one call: from the page, or from the harness itself. */
const outcome = operation({
  label: "journal.outcome",
  input: z.object({
    thread: z.string(),
    call: z.string(),
    until: z.instanceof(AbortSignal),
  }),
  depends: { read, grown },
  run: async ({ read, grown }, { input: { thread, call, until } }) => {
    let after = 0;
    while (!until.aborted) {
      const lines = read.run({ input: { thread, after } });
      for (const { body } of lines) {
        if (body.kind === "call.outcome" && body.call === call) {
          return { kind: "ended" as const, end: body.end, result: body.result };
        }
      }
      after = lines.at(-1)?.seq ?? after;
      await grown.run({ input: { thread, after, until } });
    }
    return { kind: "stopped" as const };
  },
});

/** Wakes the takers that wait for work. */
const stir = operation({
  label: "journal.stir",
  depends: { stirs: stirs.atScope.controller },
  run: ({ stirs }) => stirs.update((n) => n + 1),
});

/** Waits until a thread can be free: new work, a thread given back, or the end of a lease. */
const idle = operation({
  label: "journal.idle",
  input: z.object({ ms: z.number(), until: z.instanceof(AbortSignal) }),
  depends: { stirs: stirs.atScope.controller },
  run: async ({ stirs }, { input: { ms, until }, clock }) => {
    const woken = new AbortController();
    const off = stirs.watch(() => woken.abort());
    await clock.sleep(ms, AbortSignal.any([until, woken.signal])).catch(() => undefined);
    off();
  },
});

/** Puts a submission on the log, and wakes a taker. */
const submit = operation({
  label: "journal.submit",
  input: z.object({ thread: z.string(), body: bodyShape }),
  depends: { append, stir },
  run: ({ append, stir }, { input }) => {
    const seq = append.run({ input });
    stir.run();
    return seq;
  },
});

export const journal = capsule({
  label: "journal",
  config: { file },
  exports: { store, append, copy, read, view, grown, outcome, submit, stir, idle },
});
