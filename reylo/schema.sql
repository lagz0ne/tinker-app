-- The schema as it should be. `bun run db:dev` writes the migration that gets there.
-- STRICT: SQLite refuses a value of the wrong kind, such as 'abc' or 1.5 in an integer column.
create table notes (
  id integer primary key autoincrement,
  title text not null,
  votes integer not null default 0
) strict;
