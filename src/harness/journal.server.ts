import { Database } from "bun:sqlite";

import { capsule, data, operation, resource, tag } from "@tinkered/core";
import { z } from "zod/mini";

import { bodyShape, eventShape } from "./contract";
import { emptyView, fold } from "./view";

// The durable part: one append-only log per thread, in SQLite. A write is on disk before anyone
// hears of it, so what a reader saw is still there after a crash.

/** The log's file; `:memory:` keeps nothing past the process. */
const file = tag<string>({ label: "journal.file", default: ":memory:" });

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

    return {
      add: db.query(`INSERT INTO events
        SELECT $thread, coalesce(max(seq), 0) + 1, $at, $kind, $body
        FROM events WHERE thread = $thread RETURNING seq`),
      after: db.query("SELECT * FROM events WHERE thread = $thread AND seq > $after ORDER BY seq"),
      // A thread has work when a turn is open, or when no turn took its last submission.
      due: db.query(`SELECT thread FROM events GROUP BY thread HAVING
        sum(kind = 'turn.open') > sum(kind = 'turn.close') OR
        max(iif(kind = 'user', seq, 0)) >
          max(iif(kind = 'turn.close', json_extract(body, '$.through'), 0))`),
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

/** Threads with work, oldest first. The pump takes them. */
const queue = data<readonly string[]>({ label: "journal.queue", initial: [] });

const append = operation({
  label: "journal.append",
  input: z.object({ thread: z.string(), body: bodyShape }),
  depends: { store, heads: heads.atScope.controller },
  run: ({ store, heads }, { input: { thread, body }, clock }) => {
    const at = clock.currentTimeMillis();
    const { seq } = z
      .object({ seq: z.number() })
      .parse(
        store.add.get({ $thread: thread, $at: at, $kind: body.kind, $body: JSON.stringify(body) }),
      );
    heads.set({ thread, seq });
    return seq;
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

/** Puts a submission on the log, and the thread in the queue. */
const submit = operation({
  label: "journal.submit",
  input: z.object({ thread: z.string(), body: bodyShape }),
  depends: { append, queue: queue.atScope.controller },
  run: ({ append, queue }, { input }) => {
    const seq = append.run({ input });
    queue.update((list) => (list.includes(input.thread) ? list : [...list, input.thread]));
    return seq;
  },
});

/** After a start: the threads that the last process left with work. */
const recover = operation({
  label: "journal.recover",
  depends: { store, queue: queue.atScope.controller },
  run: ({ store, queue }) => {
    const threads = store.due.all().map((each) => z.object({ thread: z.string() }).parse(each));
    queue.set(threads.map((each) => each.thread));
  },
});

/** Threads that a worker holds. One worker a thread, so its turns never overlap. */
const busy = data<readonly string[]>({ label: "journal.busy", initial: [] });

/** Waits for queued threads that no worker holds, and holds them. */
const take = operation({
  label: "journal.take",
  input: z.object({ until: z.instanceof(AbortSignal) }),
  depends: { queue: queue.atScope.controller, busy: busy.atScope.controller },
  run: async ({ queue, busy }, { input: { until } }) => {
    const free = () => queue.get().filter((thread) => !busy.get().includes(thread));
    const woken = Promise.withResolvers<void>();
    const look = () => {
      if (until.aborted || free().length) woken.resolve();
    };
    const offs = [queue.watch(look), busy.watch(look)];
    until.addEventListener("abort", look, { once: true });
    look();

    await woken.promise;
    for (const off of offs) off();
    until.removeEventListener("abort", look);
    if (until.aborted) return [];

    const taken = free();
    queue.update((list) => list.filter((thread) => !taken.includes(thread)));
    busy.update((list) => [...list, ...taken]);
    return taken;
  },
});

const release = operation({
  label: "journal.release",
  input: z.object({ thread: z.string() }),
  depends: { busy: busy.atScope.controller },
  run: ({ busy }, { input }) => {
    busy.update((list) => list.filter((thread) => thread !== input.thread));
  },
});

export const journal = capsule({
  label: "journal",
  config: { file },
  exports: { append, read, view, grown, outcome, submit, take, release },
  hooks: {
    async start({ next, run }) {
      await run(recover, {}, { role: "setup", explain: "Finds the work a crash left" });
      await next();
    },
  },
});
