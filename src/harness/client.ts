import { capsule, data, operation, resource } from "@tinkered/core";
import { z } from "zod/mini";

import { type Event, harnessApi } from "./contract";
import { emptyView, fold, type View } from "./view";

// The page's side: it follows the log of each opened thread, and keeps one view a thread. A lost
// link is no special case: the follower asks again from the last line it has.

type Open = { readonly id: string; readonly view: View; readonly lost: boolean };

/** The threads that the page follows. */
const threads = data({ label: "harness.threads", mode: "keyed", key: (t: Open) => ({ id: t.id }) });

/** Opens a thread. A thread that is open stays as it is. */
const open = operation({
  label: "harness.open",
  input: z.object({ thread: z.string() }),
  depends: { threads: threads.atScope.controller },
  run: ({ threads }, { input: { thread } }) => {
    if (!threads.of({ id: thread }).get()) {
      threads.set({ id: thread, view: emptyView, lost: false });
    }
  },
});

/** One event on its view. A task for another agent opens that agent's thread below it. */
const take = operation({
  label: "harness.take",
  input: z.object({ event: z.custom<Event>() }),
  depends: { threads: threads.atScope.controller, fold, open },
  run: ({ threads, fold, open }, { input: { event } }) => {
    const { thread: id, body } = event;
    const view = threads.of({ id }).get()?.view ?? emptyView;
    threads.set({ id, lost: false, view: fold.run({ input: { view, event } }) });
    if (body.kind === "call.intent" && body.name === "delegate") {
      open.run({ input: { thread: `${id}~${body.call}` } });
    }
  },
});

/** The link is back, and the page has every line. */
const found = operation({
  label: "harness.found",
  input: z.object({ thread: z.string() }),
  depends: { threads: threads.atScope.controller },
  run: ({ threads }, { input: { thread } }) => {
    const now = threads.of({ id: thread }).get();
    if (now?.lost) threads.set({ ...now, lost: false });
  },
});

const stopping = resource({ label: "harness.closing", factory: (_, { closing }) => closing });

/** Reads one stream of a thread to its end. A lost link is an answer; any other fault stays a
 * fault, because asking again does not mend it. */
const listen = operation({
  label: "harness.listen",
  input: z.object({ thread: z.string() }),
  depends: {
    events: harnessApi["thread.events"],
    threads: threads.atScope.controller,
    take,
    found,
  },
  run: async ({ events, threads, take, found }, { input: { thread } }) => {
    const after = threads.of({ id: thread }).get()?.view.seq ?? 0;
    try {
      for await (const got of await events.run({ input: { thread, after } })) {
        if (got.kind === "line") take.run({ input: { event: got.event } });
        else found.run({ input: { thread } });
      }
    } catch (error) {
      if (!harnessApi.fault.is(error) || error.fault !== "link") throw error;
    }
  },
});

/** Follows one thread until the page closes. */
const follow = operation({
  label: "harness.follow",
  input: z.object({ thread: z.string() }),
  depends: { threads: threads.atScope.controller, listen, stopping },
  run: async ({ threads, listen, stopping }, { input: { thread }, clock }) => {
    let wait = 250;
    while (!stopping.aborted) {
      const from = threads.of({ id: thread }).get()?.view.seq;
      await listen.run({ input: { thread } });
      const now = threads.of({ id: thread }).get();
      if (stopping.aborted || !now) return;

      threads.set({ ...now, lost: true });
      // A stream that gave a line was a good link: start the waits again.
      wait = now.view.seq === from ? Math.min(wait * 2, 5000) : 250;
      await clock.sleep(wait, stopping).catch(() => undefined);
    }
  },
});

/** Starts one follower for each opened thread. */
const watch = operation({
  label: "harness.watch",
  depends: { threads: threads.atScope.controller, follow, stopping },
  run: async ({ threads, follow, stopping }) => {
    const followed = new Map<string, Promise<unknown>>();
    const look = () => {
      for (const { id } of threads.get()) {
        if (!followed.has(id)) followed.set(id, follow.settle({ input: { thread: id } }));
      }
    };
    const off = threads.watch(look);
    look();

    const closed = Promise.withResolvers<void>();
    stopping.addEventListener("abort", () => closed.resolve(), { once: true });
    if (stopping.aborted) closed.resolve();
    await closed.promise;
    off();
    await Promise.all(followed.values());
  },
});

export const harnessPage = capsule({
  label: "harness.page",
  exports: { threads, open },
  hooks: {
    async start({ next, run }) {
      await next();
      void run(watch, {}, { role: "worker", explain: "Follows the opened threads" });
    },
  },
});
