import { expect, test } from "vite-plus/test";

import { boot, over, say, until, wrote } from "./support/harness";

// Two server processes on one Postgres and one Redis. It runs when the run has their addresses:
// HARNESS_POSTGRES and HARNESS_REDIS.

const { HARNESS_POSTGRES, HARNESS_REDIS } = process.env;

test.runIf(HARNESS_POSTGRES && HARNESS_REDIS)(
  "a server dies in a turn: the other one goes on with it, and its page shows the whole",
  async () => {
    const shared = { HARNESS_SPACE: `test_${crypto.randomUUID()}`, HARNESS_LEASE_MS: "1000" };
    // The second one has no agent: it only shows the page.
    const first = await boot({ ...shared, HARNESS_NAME: "one" });
    const watching = await boot({ ...shared, HARNESS_NAME: "none", HARNESS_HERE: "no" });
    const words = Array.from({ length: 150 }, (_, n) => `w${n}`).join(" ");
    await say(watching, words);
    await until(() => wrote(watching) > 0);
    expect(watching.view.holder).toBe("one");
    await first.kill();

    await boot({ ...shared, HARNESS_NAME: "two" });
    await until(() => over(watching));
    expect(watching.view).toMatchObject({ holder: "two", turn: { end: "done" } });
    expect(watching.view.items.at(-1)).toMatchObject({ text: `You said: ${words}` });
  },
  20_000,
);
