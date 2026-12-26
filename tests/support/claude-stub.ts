import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

// The `claude` program's side of the Agent SDK, to make its errors at will. The real program runs
// in `harness-crash.test.ts` and `harness-consumer.test.ts`. It does what the person's words say.

const flag = (name: string) =>
  process.argv.find((each) => each.startsWith(`--${name}=`))?.slice(name.length + 3);

const print = (line: unknown) => process.stdout.write(`${JSON.stringify(line)}\n`);

const event = (type: string, delta?: unknown) =>
  print({ type: "stream_event", event: { type, delta } });

const message = (role: "assistant" | "user", content: unknown[]) =>
  print({ type: role, message: { role, content } });

const reply = (text: string, blocks: unknown[] = []) => {
  event("message_start");
  for (const [piece] of text.matchAll(/\s*\S+/g)) {
    event("content_block_delta", { type: "text_delta", text: piece });
  }
  message("assistant", [{ type: "text", text }, ...blocks]);
  event("message_stop");
};

/** The MCP servers that the SDK names in its first request. */
let servers: Record<string, { url: string }> = {};

/** Calls our question tool, as the program does: over MCP. */
const ask = async (spec: unknown) => {
  const client = new Client({ name: "stub", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(servers.tinker?.url ?? "")));
  const got = await client.callTool({ name: "ui_ask", arguments: { spec } }, undefined, {
    timeout: 60_000,
  });
  await client.close();
  return JSON.stringify({ error: got.isError ?? false, content: got.content });
};

const question = {
  root: "yes",
  elements: { yes: { type: "Button", props: { label: "Approve" }, children: [] } },
};

/** The API refuses, as for an account at its limit. */
const beFull = () => {
  const resetsAt = Math.ceil(Date.now() / 1000) + 1;
  const result = "You reached your limit";
  const content = [{ type: "text", text: result }];

  print({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt } });
  print({ type: "assistant", error: "rate_limit", message: { role: "assistant", content } });
  print({ type: "result", subtype: "success", is_error: true, result });
};

/** Words that end the program, also when its session has them. */
const breaks = (said: string) =>
  said === "Break" || said === "Always break" || words.includes("Always break");

const answer = async (said: string) => {
  if (said === "Be full") return beFull();
  if (said === "Fail") {
    return print({ type: "result", subtype: "success", is_error: true, result: "Out of credit" });
  }
  if (said === "Ask" || said === "Ask badly") {
    reply("One question.", [
      { type: "tool_use", id: "own", name: "mcp__tinker__ui_ask", input: { spec: question } },
    ]);
    reply(`You gave ${await ask(said === "Ask" ? question : { root: 1 })}`);
  } else if (said === "Read two files") {
    reply("Reading.", [
      { type: "tool_use", id: "r1", name: "Read", input: { path: "a" } },
      { type: "tool_use", id: "r2", name: "Read", input: { path: "b" } },
    ]);
    message("user", [
      { type: "tool_result", tool_use_id: "r1", content: "A" },
      { type: "tool_result", tool_use_id: "r2", content: "no file", is_error: true },
    ]);
    reply("Read.");
  } else if (said === "Read large files") {
    const sizes = [1_500_000, ...Array.from({ length: 20 }, () => 90_000)];
    reply(
      "Reading.",
      sizes.map((_, n) => ({
        type: "tool_use",
        id: `l${n}`,
        name: "Read",
        input: { n, x: "y".repeat(90_000) },
      })),
    );
    message(
      "user",
      sizes.map((size, n) => ({
        type: "tool_result",
        tool_use_id: `l${n}`,
        content: "x".repeat(size),
      })),
    );
    reply("Read.");
  } else reply(said);
  return print({ type: "result", subtype: "success", is_error: false });
};

const resumed = flag("resume");
const session = resumed ?? crypto.randomUUID();
const file = join(process.env.CLAUDE_CONFIG_DIR ?? "", "projects", "here", `${session}.jsonl`);

/** A line of the session: the SDK takes it to our store. */
const keep = (type: string, more: object) =>
  print({ type: "transcript_mirror", filePath: file, entries: [{ type, ...more }] });

/** The words of the session that the SDK put on disk before the start. */
const before = async () => {
  if (!resumed) return [];

  const { CLAUDE_CONFIG_DIR = "" } = process.env;
  const [found] = await Array.fromAsync(
    new Bun.Glob(`projects/*/${session}.jsonl`).scan(CLAUDE_CONFIG_DIR),
  );
  if (!found) return [];

  const lines = (await readFile(join(CLAUDE_CONFIG_DIR, found), "utf8")).split("\n");
  return lines.filter(Boolean).map((line) => (JSON.parse(line) as { said: string }).said);
};

const words = await before();

process.stdout.write("a line that is not JSON\n");

type Got = {
  type: string;
  request_id: string;
  request: { mcpServers?: Record<string, { url: string }> };
  uuid?: string;
  message: { content: { text: string }[] };
};

let started = false;

for await (const line of console) {
  if (!line) continue;
  const got = JSON.parse(line) as Got;
  if (got.type === "control_request") {
    servers = got.request.mcpServers ?? servers;
    const applied = { mcp_servers_applied: true };
    const response = { subtype: "success", request_id: got.request_id, response: applied };
    print({ type: "control_response", response });
    continue;
  }
  if (got.type !== "user") continue;

  if (!started) print({ type: "system", subtype: "init", session_id: session });
  started = true;
  const said = got.message.content[0]?.text ?? "";
  keep("user", { uuid: got.uuid, said });
  if (breaks(said)) process.exit(3);
  if (said === "What did I say?") {
    reply(JSON.stringify(words));
    print({ type: "result", subtype: "success", is_error: false });
  } else await answer(said);
}

process.exit(0);
