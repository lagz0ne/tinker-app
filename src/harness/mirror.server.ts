import { capsule, operation, tag } from "@tinkered/core";

import { harnessApi } from "./contract";
import { followShape } from "./hold.server";
import { journal } from "./journal.server";

// A consumer in another process has no database. It keeps a copy of each thread it works on, from
// the same stream that a page reads.

/** Reads one stream to its end. A lost link is an answer; any other fault stays a fault. */
const listen = operation({
  label: "mirror.listen",
  input: followShape,
  depends: { events: harnessApi["thread.events"], view: journal.view, copy: journal.copy },
  run: async ({ events, view, copy }, { input: { thread, current, until } }) => {
    const after = view.run({ input: { thread } }).seq;
    try {
      const lines = await events.run({ input: { thread, after }, signal: until });
      for await (const got of lines) {
        if (got.kind === "line") copy.run({ input: got.event });
        else current?.();
      }
    } catch (error) {
      if (until.aborted) return;
      if (!harnessApi.fault.is(error) || error.fault !== "link") throw error;
    }
  },
});

/** Follows one thread until `until`. */
const follow = operation({
  label: "mirror.follow",
  input: followShape,
  depends: { listen },
  run: async ({ listen }, { input, clock }) => {
    while (!input.until.aborted) {
      await listen.run({ input });
      await clock.sleep(250, input.until).catch(() => undefined);
    }
  },
});

/** What the server knows this consumer by. */
const token = tag<string>({ label: "mirror.token", secret: true });

/** The transport's `meta`: each message carries the token. */
const meta = operation({
  label: "mirror.meta",
  depends: { token },
  run: async ({ token }): Promise<Record<string, string>> => ({ token }),
});

export const mirror = capsule({
  label: "mirror",
  config: { token: token.required },
  exports: { follow, meta },
});
