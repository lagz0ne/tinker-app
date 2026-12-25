import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

// The `claude` program's side of `--print` with stream-json, for a machine that has no `claude`.
// `harness-crash.test.ts` runs the real program. It does what the person's words say.

const flag = (name: string) =>
  process.argv.find((each) => each.startsWith(`--${name}=`))?.slice(name.length + 3);

const print = (line: unknown) => process.stdout.write(`${JSON.stringify(line)}\n`);

const event = (type: string, delta?: unknown) =>
  print({ type: "stream_event", event: { type, delta } });

const message = (role: "assistant" | "user", content: unknown[]) =>
  print({ type: role, message: { role, content } });

const reply = (text: string, blocks: unknown[] = []) => {
  event("message_start");
  for (const [piece] of text.matchAll(/\s*\S+/g)) event("content_block_delta", { text: piece });
  message("assistant", [{ type: "text", text }, ...blocks]);
  event("message_stop");
};

/** Calls our question tool, as the program does: over MCP. */
const ask = async (spec: unknown) => {
  const { mcpServers } = JSON.parse(flag("mcp-config") ?? "{}") as {
    mcpServers: { tinker: { url: string } };
  };

  const client = new Client({ name: "stub", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(mcpServers.tinker.url)));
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

const answer = async (said: string) => {
  if (said === "Break") process.exit(3);
  if (said === "Fail") return print({ type: "result", is_error: true, result: "Out of credit" });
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
  } else reply(said);
  return print({ type: "result", is_error: false });
};

const session = flag("resume") ?? crypto.randomUUID();
print({ type: "system", subtype: "init", session_id: session });
print({ type: "system", subtype: "status" });
process.stdout.write("a line that is not JSON\n");

for await (const line of console) {
  if (!line) continue;
  const { message: got } = JSON.parse(line) as { message: { content: { text: string }[] } };
  await answer(got.content[0]?.text ?? "");
}

process.exit(0);
