import { DatabaseSync } from "node:sqlite";

import { capsule, data, operation, resource, tag } from "@tinkered/core";
import { migrate as reyloMigrate } from "reylo";

import type { Errors } from "~/components/errors";
import type { Sqlite } from "~/components/sql";

/** The database file; `:memory:` keeps it in memory, with one connection. */
const file = tag<string>({ label: "nodeSqlite.file", default: ":memory:" });

/** The root's own closing signal, written at start. A session resource built with this very
 * signal was built on the root itself: no call owns it, so it would never end. */
const rootClosing = data<AbortSignal | undefined>({ initial: undefined });

/** The writer, and on a file a read-only reader beside it (ADR 0203). WAL lets them overlap. */
const connection = resource({
  label: "nodeSqlite.connection",
  depends: { file },
  factory: async ({ file }, { defer }) => {
    const writer = new DatabaseSync(file);
    writer.exec("PRAGMA journal_mode = WAL");
    writer.exec("PRAGMA foreign_keys = ON");
    defer(() => writer.close());
    if (file === ":memory:") return { writer, reader: writer };

    const reader = new DatabaseSync(file, { readOnly: true });
    defer(() => reader.close());

    return { writer, reader };
  },
});

/** The shared db, for reads: committed rows only. On a file a write on it throws. */
const db = resource({
  label: "nodeSqlite.db",
  depends: { connection },
  factory: async ({ connection }): Promise<Sqlite> => ({
    dialect: "sqlite",
    client: connection.reader,
  }),
});

/** SQLite has one writer: sessions take turns, in order. */
const turn = resource({
  label: "nodeSqlite.turn",
  factory: () => {
    let tail: Promise<void> = Promise.resolve();

    return {
      take: async (): Promise<() => void> => {
        const mine = Promise.withResolvers<void>();
        const before = tail;
        tail = tail.then(() => mine.promise);
        await before;

        return mine.resolve;
      },
    };
  },
});

/** One transaction per session, in its turn. Success commits, anything else rolls back. */
const tx = resource({
  label: "nodeSqlite.tx",
  target: "session",
  depends: { connection, turn, root: rootClosing },
  factory: async (
    { connection, turn, root },
    { closing, defer, raise: coreRaise },
  ): Promise<Sqlite> => {
    const raise: Errors.Raise = coreRaise;
    if (closing === root) return raise("TransactionNeedsSession", { label: "nodeSqlite" });

    const release = await turn.take();
    try {
      connection.writer.exec("BEGIN IMMEDIATE");
    } catch (error) {
      release();
      throw error;
    }
    defer((ended) => {
      try {
        connection.writer.exec(ended.status === "success" ? "COMMIT" : "ROLLBACK");
      } finally {
        release();
      }
    });

    return { dialect: "sqlite", client: connection.writer };
  },
});

/** Reylo Migrate, in process, on the writer: it applies what reylo/migrations has and the
 * database lacks. */
const migrate = operation({
  label: "nodeSqlite.migrate",
  depends: { connection },
  run: async ({ connection }) => void (await reyloMigrate(connection.writer)),
});

/**
 * SQLite through `node:sqlite` (Node 22.5 and later, and Bun). Every SQLite driver capsule exports `db`, `tx` and `migrate`,
 * so a queries capsule takes any of them: `notesSql({ db: sqlite.db, tx: sqlite.tx })`.
 */
export const nodeSqlite = capsule({
  label: "nodeSqlite",
  config: { file },
  exports: { db, tx, migrate },
  hooks: {
    async start({ next, run, load, closing }) {
      // Migrate first, then the later capsules start: Flyway and Rails migrate before the app
      // serves, so a later start reads the schema.
      load(rootClosing, { role: "state", explain: "Marks the root, for the boundary rule" }).set(
        closing,
      );
      await run(migrate, {}, { role: "setup", explain: "Brings the schema up to date" });
      await next();
    },
  },
});
