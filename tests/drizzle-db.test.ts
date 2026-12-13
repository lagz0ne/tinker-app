import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { bunSql } from "@tinkered/bun/sql";
import { bunSqlite } from "@tinkered/bun/sqlite";
import { createScope, operation } from "@tinkered/core";
import type { Scope } from "@tinkered/core";
import { asc } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vite-plus/test";
import { z } from "zod/mini";

import { drizzlePg } from "~/components/drizzle-pg/index.server";
import { drizzleSqlite } from "~/components/drizzle-sqlite/index.server";
import { pglite } from "~/components/pglite/index.server";

import * as pgOps from "./drizzle/notes-pg";
import * as sqliteOps from "./drizzle/notes-sqlite";
import { notes as pgNotes } from "./drizzle/pg-schema";
import { notes as sqliteNotes } from "./drizzle/sqlite-schema";

// What db means beside another session's open transaction, on every driver:
// a read on db sees committed rows only, and a write on db never joins that transaction.
// SQLite keeps the second by refusing the write; Postgres commits it on its own.

const folder = mkdtempSync(join(tmpdir(), "drizzle-db-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const PG_URL = process.env.PG_URL;
const own = () => ({ signal: new AbortController().signal });
const titles = (rows: ReadonlyArray<{ title: string }>) => rows.map((row) => row.title);

/** The open write of each test: it tells when its row is in, then waits for the gate. */
let started = Promise.withResolvers<void>();
let gate = Promise.withResolvers<void>();

beforeEach(() => {
  started = Promise.withResolvers<void>();
  gate = Promise.withResolvers<void>();
});

const hold = z.object({ title: z.string(), fail: z.boolean() });

describe("SQLite / bun:sqlite, on a file", () => {
  /** A write that holds its transaction open until the gate, then fails or commits. */
  const holdWrite = operation({
    label: "dbtest.sqlite.holdWrite",
    input: hold,
    depends: { tx: drizzleSqlite.tx },
    run: async ({ tx }, { input }) => {
      await tx.insert(sqliteNotes).values({ title: input.title });
      started.resolve();
      await gate.promise;
      if (input.fail) throw new Error("the write fails after its insert");
    },
  });

  const addOnDb = operation({
    label: "dbtest.sqlite.addOnDb",
    input: z.object({ title: z.string() }),
    depends: { db: drizzleSqlite.db },
    run: async ({ db }, { input }) => void (await db.insert(sqliteNotes).values(input)),
  });

  /** One session: a write on tx, then a read on tx and a read on db. */
  const writeThenReadBoth = operation({
    label: "dbtest.sqlite.writeThenReadBoth",
    depends: { tx: drizzleSqlite.tx, db: drizzleSqlite.db },
    run: async ({ tx, db }) => {
      await tx.insert(sqliteNotes).values({ title: "mine" });
      const viaTx = titles(await tx.select().from(sqliteNotes).orderBy(asc(sqliteNotes.id)));
      const viaDb = titles(await db.select().from(sqliteNotes).orderBy(asc(sqliteNotes.id)));

      return { viaTx, viaDb };
    },
  });

  let app: Scope.Handle;

  beforeEach(async () => {
    app = await createScope({
      capsules: [
        bunSqlite({ file: join(folder, crypto.randomUUID() + ".db") }),
        drizzleSqlite({
          driver: bunSqlite.connection,
          migrations: "tests/drizzle/migrations/sqlite",
        }),
      ] as never,
    }).ready;

    return async () => void (await app.close());
  });

  test("a read on db beside an open write takes no turn and sees committed rows only", async () => {
    const writing = app.settle(holdWrite, { input: { title: "pending", fail: false }, ...own() });
    await started.promise;

    const beside = titles(await app.run(sqliteOps.listNotes));
    gate.resolve();
    const status = (await writing).status;

    expect({ beside, status }).toEqual({ beside: [], status: "success" });
    expect(titles(await app.run(sqliteOps.listNotes))).toEqual(["pending"]);
  });

  test("a write on db is refused, alone and beside an open write", async () => {
    const alone = await app.settle(addOnDb, { input: { title: "alone" } });
    const why = alone.status === "failed" ? Object(Object(alone.error).cause).message : "";

    const writing = app.settle(holdWrite, { input: { title: "kept", fail: false }, ...own() });
    await started.promise;
    const beside = (await app.settle(addOnDb, { input: { title: "beside" } })).status;
    gate.resolve();
    const status = (await writing).status;

    expect({ alone: alone.status, why, beside, status }).toEqual({
      alone: "failed",
      why: "attempt to write a readonly database",
      beside: "failed",
      status: "success",
    });
    expect(titles(await app.run(sqliteOps.listNotes))).toEqual(["kept"]);
  });

  test("in one session tx reads its own write; db reads it after the commit", async () => {
    const seen = await app.run(writeThenReadBoth, own());

    expect(seen).toEqual({ viaTx: ["mine"], viaDb: [] });
    expect(titles(await app.run(sqliteOps.listNotes))).toEqual(["mine"]);
  });
});

const postgres = [
  {
    name: "Postgres / PGlite",
    skip: false,
    capsules: () => [
      pglite(),
      drizzlePg({ driver: pglite.connection, migrations: "tests/drizzle/migrations/pg" }),
    ],
  },
  {
    name: "Postgres / Bun.sql",
    skip: !PG_URL,
    capsules: () => [
      bunSql({ url: new URL(PG_URL ?? "postgres://unset") }),
      drizzlePg({ driver: bunSql.connection, migrations: "tests/drizzle/migrations/pg" }),
    ],
  },
];

for (const driver of postgres) {
  describe.skipIf(driver.skip)(driver.name, () => {
    const holdWrite = operation({
      label: "dbtest.pg.holdWrite",
      input: hold,
      depends: { tx: drizzlePg.tx },
      run: async ({ tx }, { input }) => {
        await tx.insert(pgNotes).values({ title: input.title });
        started.resolve();
        await gate.promise;
        if (input.fail) throw new Error("the write fails after its insert");
      },
    });

    const addOnDb = operation({
      label: "dbtest.pg.addOnDb",
      input: z.object({ title: z.string() }),
      depends: { db: drizzlePg.db },
      run: async ({ db }, { input }) => void (await db.insert(pgNotes).values(input)),
    });

    let app: Scope.Handle;

    beforeAll(async () => {
      app = await createScope({ capsules: driver.capsules() as never }).ready;
    }, 60_000);
    afterAll(async () => void (await app.close()));
    beforeEach(async () => void (await app.run(pgOps.clearNotes, own())));

    test("a read on db never gives a row that is rolled back", async () => {
      const writing = app.settle(holdWrite, { input: { title: "dropped", fail: true }, ...own() });
      await started.promise;

      // PGlite has one connection, so this read waits for the gate; a pool answers at once.
      const reading = app.run(pgOps.listNotes).then(titles);
      gate.resolve();
      const status = (await writing).status;

      expect({ seen: await reading, status }).toEqual({ seen: [], status: "failed" });
    });

    test("a write on db commits on its own: it stays when the open write rolls back", async () => {
      const writing = app.settle(holdWrite, { input: { title: "dropped", fail: true }, ...own() });
      await started.promise;

      const adding = app.settle(addOnDb, { input: { title: "via db" } });
      gate.resolve();
      const status = (await writing).status;
      const viaDb = (await adding).status;

      expect({ viaDb, status }).toEqual({ viaDb: "success", status: "failed" });
      expect(titles(await app.run(pgOps.listNotes))).toEqual(["via db"]);
    });
  });
}
