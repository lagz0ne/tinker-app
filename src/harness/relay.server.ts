import { operation, resource, tag } from "@tinkered/core";
import { z } from "zod/mini";

import { type Alarm, logSlot, type Post, queueSlot, timersSlot } from "./slots";
import { add } from "./state.server";
import { change, count, free, idle, jobs, pollMs, wake } from "./thread.server";

// The way from the log to the queue and the timers, and back. Each server has one relay. Two of
// them, or one that a crash cut, can send a job twice: that changes nothing.

/** How often each job goes out once more. So a queue that lost its data gets it back. */
export const againMs = tag<number>({ label: "relay.againMs", default: 300_000 });

const stopping = resource({ label: "relay.stopping", factory: (_, { closing }) => closing });

/** Sends one job. */
const sendJob = operation({
  label: "relay.sendJob",
  input: z.object({ post: z.custom<Post>() }),
  depends: { queue: queueSlot.required, timers: timersSlot.required },
  run: async ({ queue, timers }, { input: { post } }) => {
    const { job } = post;
    if (job.kind === "timer") await timers.set(job);
    else await queue.push(job);
  },
});

/** Sends what the outbox has. A job is marked only after it went out. */
export const sendJobs = operation({
  label: "relay.sendJobs",
  depends: { log: logSlot.required, sendJob, wake },
  run: async ({ log, sendJob, wake }) => {
    for (;;) {
      const posts = await log.outbox(100);
      if (!posts.length) return;
      for (const post of posts) await sendJob.run({ input: { post } });
      await log.sent(posts);
      wake.run({ input: { name: free } });
    }
  },
});

/** Does what an alarm is for, on the log. The log knows if it is still wanted: a person may have
 * ended the wait, or another server was here first. */
const ring = operation({
  label: "relay.ring",
  input: z.object({ alarm: z.custom<Alarm>() }),
  depends: { change, add, timers: timersSlot.required },
  run: async ({ change, add, timers }, { input: { alarm } }) => {
    const { thread, id } = alarm;
    await change.run({
      input: {
        thread,
        rule: (now) => {
          const { state } = now;
          if (state.wait?.id === id) return { ...now, state: { ...state, wait: undefined } };

          const timer = state.timers.find((timer) => timer.id === id);
          if (!timer) return undefined;
          const { text, agent } = timer;
          return add.run({
            input: { draft: now, bodies: [{ kind: "user", text, agent, timer: id }] },
          });
        },
      },
    });
    await timers.drop(alarm);
  },
});

/** Rings each alarm whose time has come. It answers in how many ms the next one is. One that fails
 * stays, and does not stop the others. */
const ringDue = operation({
  label: "relay.ringDue",
  depends: { timers: timersSlot.required, ring },
  run: async ({ timers, ring }, { log }) => {
    for (;;) {
      const { due, next } = await timers.due(100);
      let rang = 0;
      for (const alarm of due) {
        const got = await ring.settle({ input: { alarm } });
        if (got.status === "success") rang += 1;
        else log.warn("relay: an alarm waits", { ...alarm, error: String(got.status) });
      }
      if (!rang) return due.length ? undefined : next;
    }
  },
});

/** Runs as long as the server: sends jobs, rings alarms, waits. */
export const relay = operation({
  label: "relay.loop",
  depends: { log: logSlot.required, againMs, pollMs, stopping, count, idle, sendJobs, ringDue },
  run: async (deps, { clock, log: logger }) => {
    const { log, againMs, pollMs, stopping, count, idle, sendJobs, ringDue } = deps;
    let again = clock.currentTimeMillis();
    while (!stopping.aborted) {
      const since = count.run({ input: { name: jobs } });
      let ms = pollMs;
      try {
        if (clock.currentTimeMillis() >= again) {
          await log.again();
          again = clock.currentTimeMillis() + againMs;
        }
        await sendJobs.run();
        ms = Math.min(ms, (await ringDue.run()) ?? ms);
      } catch (error) {
        // The jobs are still in the outbox: the next round sends them.
        logger.warn("relay: a backend did not answer", { error: String(error) });
      }
      await idle.run({ input: { name: jobs, since, ms, until: stopping } });
    }
  },
});
