import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { capsule, data, operation, resource } from "@tinkered/core";
import { z } from "zod/mini";

import { routes } from "~/components/requests/index.server";

import { ask, askInput } from "./ask.server";
import { askName } from "./contract";

// The question tool for an outside harness, over MCP: Claude Code, Codex and Pi all read MCP or a
// host tool of the same shape. The tool's result is the person's typed action.

/** The turns that may ask, each by a token of its own: the token is the address. */
const doors = data({
  label: "mcp.doors",
  mode: "keyed",
  parse: z.object({ token: z.string(), thread: z.string(), turn: z.string() }),
  key: (door) => ({ token: door.token }),
});

/** Opens a door for one turn. */
export const openDoor = operation({
  label: "mcp.open",
  input: z.object({ thread: z.string(), turn: z.string() }),
  depends: { doors: doors.atScope.controller },
  run: ({ doors }, { input, random }) => {
    const token = random.uuid();
    doors.set({ token, ...input });
    return token;
  },
});

export const shutDoor = operation({
  label: "mcp.shut",
  input: z.object({ token: z.string() }),
  depends: { doors: doors.atScope.controller },
  run: ({ doors }, { input }) => doors.delete({ token: input.token }),
});

const stopping = resource({ label: "mcp.stopping", factory: (_, { closing }) => closing });

/** Sends the stream on, with a comment line in each quiet spell: a person can take an hour, and
 * the port closes a connection that is quiet for a minute. */
const passOn = operation({
  label: "mcp.passOn",
  input: z.object({
    from: z.instanceof(ReadableStream<Uint8Array>),
    to: z.instanceof(WritableStream<Uint8Array>),
    until: z.instanceof(AbortSignal),
  }),
  run: async (_, { input: { from, to, until }, clock }) => {
    const [reader, writer] = [from.getReader(), to.getWriter()];
    const ping = new TextEncoder().encode(": waiting\n\n");
    let next = reader.read();
    while (!until.aborted) {
      const got = await Promise.race([next, clock.sleep(20_000, until).catch(() => undefined)]);
      if (!got) {
        await writer.write(ping);
        continue;
      }
      if (got.done) break;
      await writer.write(got.value);
      next = reader.read();
    }
    await writer.close();
  },
});

/** One MCP request of one turn. */
const handle = operation({
  label: "mcp.handle",
  input: z.object({ token: z.string() }),
  depends: {
    request: routes.request.required,
    reply: routes.reply.required,
    doors: doors.atScope.controller,
    stopping,
    ask,
    passOn,
  },
  run: async (deps, { input: { token }, random }) => {
    const { request, reply, ask, passOn } = deps;
    const door = deps.doors.of({ token }).get();
    if (!door) return new Response(null, { status: 404 });
    // No session, so no stream of the server's own and nothing to end.
    if (request.method !== "POST") return new Response(null, { status: 405 });

    const until = AbortSignal.any([request.signal, deps.stopping]);
    const server = new McpServer({ name: "tinker", version: "1.0.0" });
    server.registerTool(
      askName,
      {
        description:
          "Shows a surface to the person and waits. `spec` is a json-render spec: { root, elements }. The result is the action they took.",
        inputSchema: askInput,
        // Claude Code defers MCP tools; this one is in its first request.
        _meta: { "anthropic/alwaysLoad": true },
      },
      async ({ spec }) => {
        const call = { call: `${door.turn}/${random.uuid()}`, name: askName, input: { spec } };
        const { thread, turn } = door;
        const got = await ask.run({ input: { thread, turn, call, open: false, until } });

        const text = JSON.stringify(got.kind === "ended" ? got.result : got.kind);
        const isError = got.kind !== "ended" || got.end !== "done";
        return { content: [{ type: "text" as const, text }], isError };
      },
    );

    const wire = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await server.connect(wire);
    const answer = await wire.handleRequest(request);
    if (!answer.body) return answer;

    const pipe = new TransformStream<Uint8Array, Uint8Array>();
    reply(new Response(pipe.readable, answer));
    await passOn.run({ input: { from: answer.body, to: pipe.writable, until } });
    return undefined;
  },
});

export const mcp = capsule({ label: "mcp", exports: { handle } });
