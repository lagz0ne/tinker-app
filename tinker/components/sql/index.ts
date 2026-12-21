import type { PostgresClient, SqliteClient } from "reylo";

/**
 * What a SQLite driver capsule's `db` and `tx` give: the dialect, said by the driver, and its
 * client. Reylo's `SqliteClient` type also takes a Postgres client, so the dialect is what keeps
 * a Postgres driver out of a SQLite slot.
 */
export type Sqlite = { readonly dialect: "sqlite"; readonly client: SqliteClient };

/** The same, for a Postgres driver capsule. */
export type Postgres = { readonly dialect: "postgres"; readonly client: PostgresClient };
