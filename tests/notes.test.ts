import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { exits } from "@tinkered/cli/test";
import { createScope, operation, resource } from "@tinkered/core";
import type { Scope } from "@tinkered/core";
import { SQL } from "bun";
import { afterAll, beforeEach, describe, expect, test } from "vite-plus/test";
import { z } from "zod/mini";

import { bunSqlite } from "~/components/bun-sqlite/index.server";
import type { Errors } from "~/components/errors";
import { nodeSqlite } from "~/components/node-sqlite/index.server";

import { notes } from "@/notes/ops.server";
import { notesSql } from "@/notes/queries/index.gen.server";

const folder = mkdtempSync(join(tmpdir(), "notes-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

/** A call that owns its session (ADR 0090): its end commits or rolls back its tx. */
const own = () => ({ signal: new AbortController().signal });
const titles = (rows: ReadonlyArray<{ title: string }>) => rows.map((row) => row.title);

/** The open write of a test: it tells when its row is in, then waits for the gate. */
let started = Promise.withResolvers<void>();
let gate = Promise.withResolvers<void>();

/** Adds a note, then holds the transaction open until the gate; then fails or commits. */
const holdAdd = operation({
  label: "test.notes.holdAdd",
  input: z.object({ title: z.string(), fail: z.boolean() }),
  depends: { add: notesSql.addNote },
  run: async ({ add }, { input, raise: coreRaise }) => {
    const raise: Errors.Raise = coreRaise;
    await add.run({ input: { title: input.title } });
    started.resolve();
    await gate.promise;
    if (input.fail) return raise("Refused", { message: "the write fails after its insert" });
  },
});

/** "Own": a subflow run with `signal` gets its own session, so its insert commits at once. The
 * outer op takes no tx itself, so it holds no write turn; then it fails. */
const keepOneThenFail = operation({
  label: "test.notes.keepOneThenFail",
  depends: { add: notesSql.addNote },
  run: async ({ add }, { raise: coreRaise }) => {
    const raise: Errors.Raise = coreRaise;
    await add.run({ input: { title: "kept" }, signal: new AbortController().signal });

    return raise("Refused", { message: "the caller fails after its own subflow" });
  },
});

/** One file per test, on each SQLite driver capsule. The queries and the checks never change. */
const drivers = [
  {
    name: "bun:sqlite",
    driver: () => bunSqlite({ file: join(folder, `${crypto.randomUUID()}.db`) }),
  },
  {
    name: "node:sqlite",
    driver: () => nodeSqlite({ file: join(folder, `${crypto.randomUUID()}.db`) }),
  },
];

for (const { name, driver } of drivers) {
  describe(`notes on ${name}`, () => {
    let app: Scope.Handle;
    let feature: ReturnType<typeof notes>;

    beforeEach(async () => {
      started = Promise.withResolvers<void>();
      gate = Promise.withResolvers<void>();
      const sqlite = driver();
      feature = notes();
      app = await createScope({
        capsules: [
          exits({ file: process.env.TINKER_EXITS }),
          sqlite,
          notesSql({ db: sqlite.db, tx: sqlite.tx }),
          feature,
        ],
      }).ready;

      return async () => void (await app.close());
    });

    test("start migrates; add, vote and list follow, typed from the .sql files", async () => {
      const row = await app.run(feature.add, { input: { title: "first" }, ...own() });
      const voted = await app.run(feature.vote, { input: { id: row.id }, ...own() });
      const gone = await app.run(feature.vote, { input: { id: 99 }, ...own() });

      expect({ row, voted, gone }).toEqual({
        row: { id: 1, title: "first", votes: 0 },
        voted: { kind: "voted", votes: 1 },
        gone: { kind: "gone", id: 99 },
      });
      expect(await app.run(feature.list)).toEqual([{ id: 1, title: "first", votes: 1 }]);
    });

    test("a failed call rolls back every write of its session", async () => {
      gate.resolve();
      const failed = await app.settle(holdAdd, { input: { title: "ghost", fail: true }, ...own() });
      const kept = await app.settle(holdAdd, { input: { title: "kept", fail: false }, ...own() });

      expect([failed.status, kept.status]).toEqual(["failed", "success"]);
      expect(titles(await app.run(feature.list))).toEqual(["kept"]);
    });

    test("a read on db beside an open write takes no turn and sees committed rows only", async () => {
      const writing = app.settle(holdAdd, { input: { title: "pending", fail: false }, ...own() });
      await started.promise;

      const beside = titles(await app.run(feature.list));
      gate.resolve();
      const status = (await writing).status;

      expect({ beside, status }).toEqual({ beside: [], status: "success" });
      expect(titles(await app.run(feature.list))).toEqual(["pending"]);
    });

    test("ten parallel calls each commit their own transaction, one turn at a time", async () => {
      await Promise.all(
        Array.from({ length: 10 }, (_, index) =>
          app.run(feature.add, { input: { title: `parallel ${index}` }, ...own() }),
        ),
      );

      expect(await app.run(feature.list)).toHaveLength(10);
    });

    test("a forced session close rolls back; a graceful close commits", async () => {
      const forced = app.createSession();
      await forced.run(feature.add, { input: { title: "dropped" } });
      const graceful = app.createSession();
      const closed = (await forced.close()).status;
      await graceful.run(feature.add, { input: { title: "kept" } });

      expect([closed, (await graceful.close({ graceful: true })).status]).toEqual([
        "cancelled",
        "success",
      ]);
      expect(titles(await app.run(feature.list))).toEqual(["kept"]);
    });

    test("own: a subflow with signal commits on its own; the caller still fails", async () => {
      const result = await app.settle(keepOneThenFail, own());

      expect(result.status).toBe("failed");
      expect(titles(await app.run(feature.list))).toEqual(["kept"]);
    });

    test("boundary: a root run with no session of its own is refused", async () => {
      const result = await app.settle(feature.add, { input: { title: "nowhere" } });

      expect(result.status === "failed" && Object(result.error).kind).toBe(
        "TransactionNeedsSession",
      );
    });
  });
}

describe("each slot of a queries capsule takes a driver of its dialect", () => {
  /** A Postgres client: Reylo's own `SqliteClient` type takes it too. */
  const postgres = () => new SQL("postgres://nobody@127.0.0.1:1/none");

  test("a Postgres driver is a type error in a SQLite slot", () => {
    const pg = resource({
      label: "test.pg.db",
      factory: async () => ({ dialect: "postgres" as const, client: postgres() }),
    });

    // @ts-expect-error: the slot takes `{ dialect: "sqlite" }`
    expect(() => notesSql({ db: pg, tx: pg })).not.toThrow();
  });

  test("start refuses a driver that says another dialect", async () => {
    const sqlite = bunSqlite();
    const liar = resource({
      label: "test.liar.db",
      factory: async () => ({ dialect: "postgres" as const, client: postgres() }),
    });

    const started = createScope({
      capsules: [
        exits({ file: process.env.TINKER_EXITS }),
        sqlite,
        // @ts-expect-error: a cast in a cmd would get this far; start stops it
        notesSql({ db: liar, tx: sqlite.tx }),
      ],
    }).settled;

    expect(await started).toMatchObject({
      status: "failed",
      error: {
        kind: "DriverDialect",
        payload: { slot: "db", expected: "sqlite", found: "postgres" },
      },
    });
  });

  test("start refuses a client of another engine that says sqlite", async () => {
    const sqlite = bunSqlite();
    const liar = resource({
      label: "test.liar.tx",
      factory: async () => ({ dialect: "sqlite" as const, client: postgres() }),
    });

    const started = createScope({
      capsules: [
        exits({ file: process.env.TINKER_EXITS }),
        sqlite,
        notesSql({ db: sqlite.db, tx: liar }),
      ],
    }).settled;

    expect(await started).toMatchObject({
      status: "failed",
      error: { kind: "DriverDialect", payload: { slot: "tx", expected: "sqlite" } },
    });
  });
});
