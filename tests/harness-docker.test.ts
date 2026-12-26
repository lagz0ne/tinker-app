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

/** Starts a consumer in a container. It gets the address, the token and the model's address. */
const container = async (live: Live, api: string, name: string) => {
  const env = {
    HARNESS_URL: `ws://${out}:${live.port}/rpc`,
    HARNESS_TOKEN: "local-token",
    HARNESS_NAME: name,
    ANTHROPIC_BASE_URL: api.replace("localhost", out),
    ANTHROPIC_API_KEY: "local-script",
  };
  const vars = Object.entries(env).map(([key, value]) => `--env=${key}=${value}`);

  const run = ["run", "--detach", "--rm", `--add-host=${out}:host-gateway`, ...vars, image];
  const id = (await Bun.$`docker ${run}`.quiet().text()).trim();

  const kill = () => Bun.$`docker kill ${id}`.quiet().nothrow();
  closers.push(kill);
  return { kill };
};

const outside = { HARNESS_HERE: "no", HARNESS_TOKEN: "local-token", HARNESS_LEASE_MS: "3000" };

docked(
  "a container is killed in a Claude Code turn: a new container goes on with the session",
  async () => {
    const { api, live } = await bootClaude(outside);
    const first = await container(live, api.url, "box-1");
    await say(live, "Count to two hundred", "claude-code");
    await until(() => wrote(live) > 30);
    await first.kill();
    await container(live, api.url, "box-2");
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
  "Claude Code in a container asks, and the tap comes back typed",
  async () => {
    const { api, live } = await bootClaude(outside);
    await container(live, api.url, "box-1");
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
