import { capsule, operation } from "@tinkered/core";
import { z } from "zod/mini";

import { notesSql } from "./queries/index.gen.server";

/** Adds a note in the call's transaction. Its row type comes from add_note.sql. */
const add = operation({
  label: "notes.add",
  input: z.object({ title: z.string().check(z.minLength(1)) }),
  depends: { add: notesSql.addNote },
  run: async ({ add }, { input }) => add.run({ input }),
});

/** One vote. An update by key with `returning` is `Row | null`: no row means the note is gone. */
const vote = operation({
  label: "notes.vote",
  input: z.object({ id: z.int() }),
  depends: { vote: notesSql.voteNote },
  run: async ({ vote }, { input }) => {
    const row = await vote.run({ input });
    if (!row) return { kind: "gone" as const, id: input.id };

    return { kind: "voted" as const, votes: row.votes };
  },
});

/** Every note, on the shared reader: committed rows only. */
const list = operation({
  label: "notes.list",
  depends: { list: notesSql.listNotes },
  run: async ({ list }) => list.run(),
});

/**
 * The notes feature: plain SQL in queries/, typed by Reylo from the dev database. Install it
 * after its queries capsule, which takes the driver:
 * `notesSql({ db: sqlite.db, tx: sqlite.tx })`, then `notes()`.
 */
export const notes = capsule({ label: "notes", exports: { add, vote, list } });
