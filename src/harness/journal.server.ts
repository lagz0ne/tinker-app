import { capsule, data, operation, resource } from "@tinkered/core";
import { z } from "zod/mini";

import { type Event, eventShape } from "./contract";
import { emptyView, fold, type View } from "./view";

// A consumer's copy of the threads that it works on, in memory. The server's log fills it, also
// for the consumer inside the server. So an agent reads at once, and the log can be anywhere.

type Copy = {
  view: View;
  readonly lines: Event[];
  /** How many follow it. With none, it goes away. */
  users: number;
};

const copies = resource({ label: "journal.copies", factory: () => new Map<string, Copy>() });

/** The last line of each copy: a reader waits on it. */
const heads = data({
  label: "journal.heads",
  mode: "keyed",
  parse: z.object({ thread: z.string(), seq: z.number() }),
  key: (head) => ({ thread: head.thread }),
});

const threadInput = z.object({ thread: z.string() });

/** Starts the copy of a thread, or uses the one that is there. */
const open = operation({
  label: "journal.open",
  input: threadInput,
  depends: { copies },
  run: ({ copies }, { input: { thread } }) => {
    const copy = copies.get(thread) ?? { view: emptyView, lines: [], users: 0 };
    copy.users += 1;
    copies.set(thread, copy);
  },
});

const shut = operation({
  label: "journal.shut",
  input: threadInput,
  depends: { copies, heads: heads.atScope.controller },
  run: ({ copies, heads }, { input: { thread } }) => {
    const copy = copies.get(thread);
    if (!copy) return;

    copy.users -= 1;
    if (copy.users) return;

    copies.delete(thread);
    heads.set({ thread, seq: 0 });
  },
});

/** Puts a line of the log on the copy, under the number it has there. One that the copy has
 * changes nothing. */
const copy = operation({
  label: "journal.copy",
  input: eventShape,
  depends: { copies, fold, heads: heads.atScope.controller },
  run: ({ copies, fold, heads }, { input: event }) => {
    const { thread, seq } = event;
    const copy = copies.get(thread);
    if (!copy || seq <= copy.view.seq) return;

    copy.lines.push(event);
    copy.view = fold.run({ input: { view: copy.view, event } });
    heads.set({ thread, seq });
  },
});

const read = operation({
  label: "journal.read",
  input: z.object({ thread: z.string(), after: z.number() }),
  depends: { copies },
  run: ({ copies }, { input: { thread, after } }): readonly Event[] =>
    // The numbers have no gap, and the first is 1.
    copies.get(thread)?.lines.slice(after) ?? [],
});

/** Where the thread stands. */
const view = operation({
  label: "journal.view",
  input: threadInput,
  depends: { copies },
  run: ({ copies }, { input: { thread } }) => copies.get(thread)?.view ?? emptyView,
});

/** Waits until the thread has a line past `after`, or until `until` aborts. */
const grown = operation({
  label: "journal.grown",
  input: z.object({
    thread: z.string(),
    after: z.number(),
    until: z.instanceof(AbortSignal),
  }),
  depends: { heads: heads.atScope.controller },
  run: async ({ heads }, { input: { thread, after, until } }) => {
    const head = heads.of({ thread });
    const woken = Promise.withResolvers<void>();
    const look = () => {
      if (until.aborted || (head.get()?.seq ?? 0) > after) woken.resolve();
    };
    const off = head.watch(look);
    until.addEventListener("abort", look, { once: true });
    look();

    await woken.promise;
    off();
    until.removeEventListener("abort", look);
  },
});

/** Waits for the end of one call: from the page, or from the harness itself. */
const outcome = operation({
  label: "journal.outcome",
  input: z.object({
    thread: z.string(),
    call: z.string(),
    until: z.instanceof(AbortSignal),
  }),
  depends: { read, grown },
  run: async ({ read, grown }, { input: { thread, call, until } }) => {
    let after = 0;
    while (!until.aborted) {
      const lines = read.run({ input: { thread, after } });
      for (const { body } of lines) {
        if (body.kind === "call.outcome" && body.call === call) {
          return { kind: "ended" as const, end: body.end, result: body.result };
        }
      }
      after = lines.at(-1)?.seq ?? after;
      await grown.run({ input: { thread, after, until } });
    }
    return { kind: "stopped" as const };
  },
});

export const journal = capsule({
  label: "journal",
  exports: { open, shut, copy, read, view, grown, outcome },
});
