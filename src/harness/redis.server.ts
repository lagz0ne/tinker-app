import { capsule, resource, tag } from "@tinkered/core";
import { RedisClient } from "bun";
import { z } from "zod/mini";

import type { Queue, Timers } from "./slots";

// The queue and the timers on Redis: many servers can share them. Each call is one script, so it
// happens whole or not at all, and the time is that of Redis. If Redis loses its data, the log's
// outbox gives it back.

const url = tag<string>({ label: "redis.url", secret: true });
/** The start of each key. The braces keep all of them in one slot of a cluster. */
const prefix = tag<string>({ label: "redis.prefix", default: "{harness}" });

const ask = resource({
  label: "redis.ask",
  depends: { url: url.required, prefix },
  factory: ({ url, prefix }, { defer }) => {
    // A command does not wait for Redis to come back: the relay and the consumers try again.
    const client = new RedisClient(url, { enableOfflineQueue: false, connectionTimeout: 2000 });
    defer(() => client.close());
    return async (script: string, ...args: (string | number)[]): Promise<unknown> => {
      if (!client.connected) await client.connect();
      return client.send("EVAL", [`${start}${script}`, "1", prefix, ...args.map(String)]);
    };
  },
});

// `free:<agent>`: threads that no one holds, by place. `held`: held threads, by the end of the
// hold. `item:<thread>`: agent, place, receipt, holder; `again` when it was pushed meanwhile;
// `lapsed` when its hold ran out.
const start = `
  local p, t = KEYS[1], redis.call("TIME")
  local now = t[1] * 1000 + math.floor(t[2] / 1000)
  local item = function(thread) return p .. ":item:" .. thread end
  local free = function(agent) return p .. ":free:" .. agent end
  local get = function(thread, name) return redis.call("HGET", item(thread), name) end
  local held = p .. ":held"
  local lapse = function(thread, at)
    redis.call("ZREM", held, thread)
    redis.call("ZADD", free(get(thread, "agent")), get(thread, "place"), thread)
    redis.call("HSET", item(thread), "lapsed", at)
  end
`;

const push = `
  local thread, agent = ARGV[1], ARGV[2]
  local old = get(thread, "agent")
  if not old then
    local place = redis.call("INCR", p .. ":place")
    redis.call("HSET", item(thread), "agent", agent, "place", place)
    redis.call("ZADD", free(agent), place, thread)
    return 1
  end
  redis.call("HSET", item(thread), "agent", agent)
  if get(thread, "receipt") then redis.call("HSET", item(thread), "again", 1) end
  if redis.call("ZREM", free(old), thread) == 1 then
    redis.call("ZADD", free(agent), get(thread, "place"), thread)
  end
  return 1`;

const take = `
  local holder, receipt, ms = ARGV[1], ARGV[2], tonumber(ARGV[3])
  local gone = redis.call("ZRANGEBYSCORE", held, "-inf", now, "WITHSCORES")
  for i = 1, #gone, 2 do lapse(gone[i], gone[i + 1]) end
  local thread, place, from
  for i = 4, #ARGV do
    local first = redis.call("ZRANGE", free(ARGV[i]), 0, 0, "WITHSCORES")
    if first[1] and (not place or tonumber(first[2]) < place) then
      thread, place, from = first[1], tonumber(first[2]), ARGV[i]
    end
  end
  if not thread then
    local next = redis.call("ZRANGE", held, 0, 0, "WITHSCORES")
    return {"none", next[2] and tostring(next[2] - now) or ""}
  end
  local lapsed = get(thread, "lapsed")
  redis.call("ZREM", free(from), thread)
  redis.call("HDEL", item(thread), "again", "lapsed")
  redis.call("HSET", item(thread), "receipt", receipt, "holder", holder)
  redis.call("ZADD", held, now + ms, thread)
  return {"item", thread, lapsed and tostring(now - lapsed) or ""}`;

const keep = `
  local thread = ARGV[1]
  if get(thread, "receipt") ~= ARGV[2] then return 0 end
  redis.call("ZREM", free(get(thread, "agent")), thread)
  redis.call("HDEL", item(thread), "lapsed")
  redis.call("ZADD", held, now + tonumber(ARGV[3]), thread)
  return 1`;

const isHeld = `
  local till = redis.call("ZSCORE", held, ARGV[1])
  if till and tonumber(till) > now and get(ARGV[1], "receipt") == ARGV[2] then return 1 end
  return 0`;

const done = `
  local thread = ARGV[1]
  if get(thread, "receipt") ~= ARGV[2] then return 0 end
  local agent, again = get(thread, "agent"), get(thread, "again") or ARGV[3] == "1"
  redis.call("ZREM", held, thread)
  redis.call("ZREM", free(agent), thread)
  redis.call("DEL", item(thread))
  if again then
    local place = redis.call("INCR", p .. ":place")
    redis.call("HSET", item(thread), "agent", agent, "place", place)
    redis.call("ZADD", free(agent), place, thread)
  end
  return 1`;

const release = `
  for _, thread in ipairs(redis.call("ZRANGE", held, 0, -1)) do
    if get(thread, "holder") == ARGV[1] then
      lapse(thread, math.min(now, tonumber(redis.call("ZSCORE", held, thread))))
    end
  end
  return 1`;

const texts = z.array(z.string());

const queue = resource({
  label: "redis.queue",
  depends: { ask },
  factory: ({ ask }, { random }): Queue => ({
    push: async ({ thread, agent }) => {
      await ask(push, thread, agent);
    },
    take: async ({ holder, agents, ms }) => {
      const receipt = random.uuid();
      const [kind, one = "", two] = texts.parse(await ask(take, holder, receipt, ms, ...agents));
      if (kind === "none") return { kind, next: one ? Number(one) : undefined };
      return { kind: "item", thread: one, receipt, lapsed: two ? Number(two) : undefined };
    },
    keep: async ({ thread, receipt, ms }) => (await ask(keep, thread, receipt, ms)) === 1,
    held: async ({ thread, receipt }) => (await ask(isHeld, thread, receipt)) === 1,
    done: async ({ thread, receipt, again }) => {
      await ask(done, thread, receipt, Number(again));
    },
    release: async (holder) => {
      await ask(release, holder);
    },
  }),
});

const setAlarm = `redis.call("ZADD", p .. ":alarms", "NX", ARGV[2], ARGV[1]) return 1`;
const dropAlarm = `redis.call("ZREM", p .. ":alarms", ARGV[1]) return 1`;

const dueAlarms = `
  local due = redis.call("ZRANGEBYSCORE", p .. ":alarms", "-inf", now, "LIMIT", 0, ARGV[1])
  local next = redis.call("ZRANGEBYSCORE", p .. ":alarms", "(" .. now, "+inf", "WITHSCORES",
    "LIMIT", 0, 1)
  table.insert(due, 1, next[2] and tostring(next[2] - now) or "")
  return due`;

const alarmShape = z.object({ thread: z.string(), id: z.string() });

const timers = resource({
  label: "redis.timers",
  depends: { ask },
  // The name of an alarm is the alarm as JSON, always with its keys in this order.
  factory: ({ ask }): Timers => {
    return {
      set: async ({ at, thread, id }) => {
        await ask(setAlarm, JSON.stringify({ thread, id }), at);
      },
      due: async (most) => {
        const [next, ...due] = texts.parse(await ask(dueAlarms, most));
        return {
          due: due.map((text) => alarmShape.parse(JSON.parse(text))),
          next: next ? Number(next) : undefined,
        };
      },
      drop: async ({ thread, id }) => {
        await ask(dropAlarm, JSON.stringify({ thread, id }));
      },
    };
  },
});

export const redis = capsule({
  label: "redis",
  config: { url: url.required, prefix },
  exports: { queue, timers },
});
