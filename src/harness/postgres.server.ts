import { capsule, resource, tag } from "@tinkered/core";
import { SQL } from "bun";
import { z } from "zod/mini";

import type { Log, Post } from "./slots";

// The log on Postgres: many servers can share it.

const url = tag<string>({ label: "postgres.url", secret: true });

/** The schema that has the tables. It is made at the first use. */
const schema = tag<string>({ label: "postgres.schema", default: "harness" });

const tables = `
  CREATE TABLE IF NOT EXISTS events (
    thread text NOT NULL, seq integer NOT NULL, at bigint NOT NULL, body text NOT NULL,
    PRIMARY KEY (thread, seq));
  CREATE TABLE IF NOT EXISTS states (
    thread text PRIMARY KEY, rev integer NOT NULL, state text NOT NULL);
  CREATE TABLE IF NOT EXISTS sessions (
    thread text NOT NULL, session text NOT NULL, part text COLLATE "C" NOT NULL,
    at integer NOT NULL, text text NOT NULL, PRIMARY KEY (thread, session, part, at));
  CREATE TABLE IF NOT EXISTS jobs (
    key text PRIMARY KEY, place bigserial, rev integer NOT NULL, sent boolean NOT NULL,
    job text NOT NULL);
  CREATE INDEX IF NOT EXISTS unsent ON jobs (place) WHERE NOT sent;`;

const stateRows = z.array(z.object({ rev: z.number(), state: z.string() }));

const eventRows = z.array(
  z.object({ thread: z.string(), seq: z.number(), at: z.coerce.number(), body: z.string() }),
);

const pieceRows = z.array(z.object({ part: z.string(), at: z.number(), text: z.string() }));
const postRows = z.array(z.object({ key: z.string(), rev: z.number(), job: z.string() }));

const log = resource({
  label: "postgres.log",
  depends: { url: url.required, schema },
  factory: ({ url, schema }, { defer }): Log => {
    const pool = new SQL(url, { max: 8, connection: { search_path: JSON.stringify(schema) } });
    defer(() => pool.close());
    const make = async (sql: SQL) => {
      // Two servers that start together must not make the tables together.
      await sql`SELECT pg_advisory_xact_lock(hashtext(${schema}))`;
      await sql`CREATE SCHEMA IF NOT EXISTS ${sql(schema)}`;
      await sql.unsafe(tables);
    };
    let made: Promise<unknown> | undefined;
    /** Makes the tables at the first use. A try that failed is not kept. */
    const db = async () => {
      made ??= pool.begin(make);
      try {
        await made;
      } catch (error) {
        made = undefined;
        throw error;
      }
      return pool;
    };

    return {
      load: async (thread) => {
        const sql = await db();
        const [row] = stateRows.parse([
          ...(await sql`SELECT rev, state FROM states WHERE thread = ${thread}`),
        ]);
        return row && { rev: row.rev, state: JSON.parse(row.state) };
      },
      commit: async (change) => {
        const pool = await db();
        return pool.begin(async (sql) => {
          const { thread, rev, piece } = change;
          const state = JSON.stringify(change.state);
          const { count } = rev
            ? await sql`UPDATE states SET rev = rev + 1, state = ${state}
                WHERE thread = ${thread} AND rev = ${rev}`
            : await sql`INSERT INTO states VALUES (${thread}, 1, ${state})
                ON CONFLICT DO NOTHING`;
          if (!count) return false;

          const lines = change.lines.map(({ seq, at, body }) => ({
            thread,
            seq,
            at,
            body: JSON.stringify(body),
          }));
          if (lines.length) await sql`INSERT INTO events ${sql(lines)}`;
          for (const { key, job } of change.put) {
            await sql`INSERT INTO jobs AS old (key, rev, sent, job)
              VALUES (${key}, 1, false, ${JSON.stringify(job)})
              ON CONFLICT (key) DO UPDATE SET rev = old.rev + 1, sent = false, job = excluded.job`;
          }
          for (const key of change.over) await sql`DELETE FROM jobs WHERE key = ${key}`;
          if (!piece) return true;

          const { session, part, at, text } = piece;
          await sql`DELETE FROM sessions
            WHERE thread = ${thread} AND session = ${session} AND part = ${part} AND at >= ${at}`;
          await sql`INSERT INTO sessions
            VALUES (${thread}, ${session}, ${part}, ${at}, ${JSON.stringify(text)})`;
          return true;
        });
      },
      read: async ({ thread, after }) => {
        const sql = await db();
        const rows = await sql`SELECT * FROM events
          WHERE thread = ${thread} AND seq > ${after} ORDER BY seq`;
        return eventRows.parse([...rows]).map((row) => ({ ...row, body: JSON.parse(row.body) }));
      },
      pieces: async ({ thread, session, after, most }) => {
        const sql = await db();
        const rows = await sql`SELECT part, at, text FROM sessions
          WHERE thread = ${thread} AND session = ${session}
            AND (part, at) > (${after.part} COLLATE "C", ${after.at})
          ORDER BY part, at LIMIT ${most}`;
        return pieceRows
          .parse([...rows])
          .map((row) => ({ ...row, text: z.string().parse(JSON.parse(row.text)) }));
      },
      outbox: async (most) => {
        const sql = await db();
        const rows = await sql`SELECT key, rev, job FROM jobs
          WHERE NOT sent ORDER BY place LIMIT ${most}`;
        return postRows.parse([...rows]).map((row): Post => ({ ...row, job: JSON.parse(row.job) }));
      },
      sent: async (posts) => {
        const sql = await db();
        for (const { key, rev } of posts) {
          await sql`UPDATE jobs SET sent = true WHERE key = ${key} AND rev = ${rev}`;
        }
      },
      again: async () => {
        const sql = await db();
        await sql`UPDATE jobs SET sent = false`;
      },
    };
  },
});

export const postgres = capsule({
  label: "postgres",
  config: { url: url.required, schema },
  exports: { log },
});
