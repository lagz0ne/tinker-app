update notes set votes = votes + 1 where id = :id
returning id, votes
