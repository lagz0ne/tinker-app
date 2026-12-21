create table notes (
  id integer primary key autoincrement,
  title text not null,
  votes integer not null default 0
) strict;
