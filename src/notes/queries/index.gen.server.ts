// Written by scripts/sql-ops.ts from src/notes/queries: change the .sql files, then run
// `bun run db:generate`.
import { capsule, operation, tag } from "@tinkered/core";
import type { Resource } from "@tinkered/core";
import { z } from "zod/mini";

import type { Errors } from "~/components/errors";
import type { Sqlite } from "~/components/sql";

import dialectSql from "./_dialect.sql";
import addNoteSql from "./add_note.sql";
import listNotesSql from "./list_notes.sql";
import voteNoteSql from "./vote_note.sql";

/** A sqlite driver's shared reader, such as `bunSqlite.db`. */
const db = tag<Resource.Handle<Promise<Sqlite>>>({ label: "notes.sql.db" });

/** A sqlite driver's session transaction, such as `bunSqlite.tx`. */
const tx = tag<Resource.Handle<Promise<Sqlite>>>({ label: "notes.sql.tx" });

/** src/notes/queries/add_note.sql, in the call's transaction. */
const addNote = operation({
  label: "notes.sql.add_note",
  input: z.object({ title: z.string() }),
  depends: { tx },
  run: async ({ tx }, { input }) => addNoteSql.run(tx.client, input),
});

/** src/notes/queries/list_notes.sql, on the shared reader. */
const listNotes = operation({
  label: "notes.sql.list_notes",
  depends: { db },
  run: async ({ db }) => listNotesSql.run(db.client),
});

/** src/notes/queries/vote_note.sql, in the call's transaction. */
const voteNote = operation({
  label: "notes.sql.vote_note",
  input: z.object({ id: z.int() }),
  depends: { tx },
  run: async ({ tx }, { input }) => voteNoteSql.run(tx.client, input),
});

/**
 * Start's check that each slot holds a sqlite driver: the dialect it says, then a
 * statement only sqlite runs. Reylo runs a query on any client it is given, so a
 * driver that says the wrong dialect fails here, before the app serves.
 */
const probe = operation({
  label: "notes.sql.probe",
  depends: { db, tx },
  run: async ({ db, tx }, { raise: coreRaise }) => {
    const raise: Errors.Raise = coreRaise;
    const expected = "sqlite";

    for (const [slot, side] of [
      ["db", db],
      ["tx", tx],
    ] as const) {
      if (side.dialect !== expected) {
        return raise("DriverDialect", {
          capsule: "notes.sql",
          slot,
          expected,
          found: side.dialect,
        });
      }

      // Another engine refuses the statement with its own error, which .try() does not read.
      const found = await dialectSql.run(side.client).then(
        () => expected,
        (error: Error) => error.message,
      );
      if (found !== expected) {
        return raise("DriverDialect", { capsule: "notes.sql", slot, expected, found });
      }
    }
  },
});

/** The queries of src/notes/queries: `notesSql({ db: driver.db, tx: driver.tx })`. */
export const notesSql = capsule({
  label: "notes.sql",
  config: { db: db.required, tx: tx.required },
  exports: { addNote, listNotes, voteNote },
  hooks: {
    async start({ next, run }) {
      const own = { signal: new AbortController().signal };
      await run(probe, own, { role: "setup", explain: "Checks each slot holds a sqlite driver" });
      await next();
    },
  },
});
