insert into notes (title) values (:title)
returning id, title, votes
