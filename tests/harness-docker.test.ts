import { expect, test } from "vite-plus/test";

import { harnessApi } from "@/harness/contract";

import {
  bootClaude,
  call,
  closers,
  count,
  type Live,
  over,
  say,
  until,
  wrote,
} from "./support/harness";

// The consumer as a container: a machine of its own, with no file of the server or of the other
// containers. It needs Docker and the image, so it runs only when the image is named:
//   docker build -f consumer.Dockerfile -t harness-consumer .
//   HARNESS_IMAGE=harness-consumer bun run test tests/harness-docker.test.ts

const image = process.env.HARNESS_IMAGE ?? "";
const docked = test.skipIf(!image);

/** How a container calls the machine that runs it. */
const out = "host.docker.internal";

/** Starts a consumer in a container. It gets the server's address and the token, and no key. */
const container = async (live: Live, name: string) => {
  const env = {
    HARNESS_URL: `ws://${out}:${live.port}/rpc`,
    HARNESS_TOKEN: "local-token",
    HARNESS_NAME: name,
  };
  const vars = Object.entries(env).map(([key, value]) => `--env=${key}=${value}`);

  const run = ["run", "--detach", "--rm", `--add-host=${out}:host-gateway`, ...vars, image];
  const id = (await Bun.$`docker ${run}`.quiet().text()).trim();

  const kill = () => Bun.$`docker kill ${id}`.quiet().nothrow();
  closers.push(kill);

  /** Runs a line of shell in the container, as the agent's own user. Docker gives it the container's
   * variables too, so the token is blanked: what it finds, it found in another process. */
  const sh = (line: string) =>
    Bun.$`docker exec --env=HARNESS_TOKEN= ${id} sh -c ${line}`.quiet().nothrow().text();
  return { kill, sh };
};

const outside = { HARNESS_HERE: "no", HARNESS_TOKEN: "local-token", HARNESS_LEASE_MS: "3000" };

docked(
  "a container is killed in a Claude Code turn: a new container goes on with the session",
  async () => {
    const { api, live } = await bootClaude(outside);
    const first = await container(live, "box-1");
    await say(live, "Count to two hundred", "claude-code");
    await until(() => wrote(live) > 30);
    await first.kill();
    await container(live, "box-2");
    await until(() => over(live));

    expect(live.view.holder).toBe("box-2");
    expect(live.view.turn).toMatchObject({ end: "done" });
    expect(live.view.items.at(-1)).toMatchObject({ text: "I went on." });
    expect(await count(live, "turn.open")).toBe(1);
    const asked = JSON.stringify(api.requests.at(-1)?.messages);
    expect(asked.split("Count to two hundred")).toHaveLength(2);
  },
  60_000,
);

docked(
  "the agent in a container finds no key of ours; its own ends with the lease",
  async () => {
    const { api, live } = await bootClaude(outside);
    const box = await container(live, "box-1");
    await say(live, "Deploy it", "claude-code");
    await until(() => call(live, "ui_ask") !== undefined);

    // Every environment that this user can read: the consumer's own is not one of them.
    const found = await box.sh("cat /proc/[0-9]*/environ 2>/dev/null | tr '\\0' '\\n'");
    expect(found).toContain("ANTHROPIC_BASE_URL");
    expect(found).not.toContain("local-token");
    expect(found).not.toContain("local-script");
    const key = /ANTHROPIC_API_KEY=(.+)/.exec(found)?.[1] ?? "";
    expect(key).not.toBe("");

    const ask = () =>
      fetch(`http://localhost:${live.port}/api/model/v1/messages`, {
        method: "POST",
        headers: { "x-api-key": key },
        body: JSON.stringify({ messages: [] }),
      });
    expect((await ask()).status).toBe(200);
    expect([...api.keys]).toEqual(["local-script"]);

    const block = call(live, "ui_ask")?.id ?? "";
    const act = { action: "approve" as const, params: {} };
    await live.tab.run(harnessApi["surface.act"], { input: { thread: "t", block, act } });
    await until(() => over(live));
    await expect.poll(async () => (await ask()).status).toBe(401);
  },
  60_000,
);

docked(
  "Claude Code in a container asks, and the tap comes back typed",
  async () => {
    const { live } = await bootClaude(outside);
    await container(live, "box-1");
    await say(live, "Deploy it", "claude-code");
    await until(() => call(live, "ui_ask") !== undefined);
    const block = call(live, "ui_ask")?.id ?? "";
    const act = { action: "approve" as const, params: { note: "Friday is fine" } };
    const tap = { input: { thread: "t", block, act } };
    expect(await live.tab.run(harnessApi["surface.act"], tap)).toEqual({ kind: "answered" });
    await until(() => over(live));

    expect(live.view.turn).toMatchObject({ agent: "claude-code", end: "done" });
    expect(live.view.items.at(-1)).toMatchObject({
      text: expect.stringContaining("Friday is fine"),
    });
  },
  60_000,
);
