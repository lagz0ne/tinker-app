/** The model's side of Claude Code, scripted: Anthropic's Messages stream on a local port. The
 * real `claude` program runs against it, so no key and no network are used. */

type Block = { type: string; text?: string; tool_use_id?: string; content?: unknown };

type Asked = {
  messages: { role: string; content: string | Block[] }[];
  tools?: { name: string }[];
};

const question = {
  spec: {
    root: "box",
    elements: {
      box: { type: "Card", props: { title: "Deploy" }, children: ["yes"] },
      yes: {
        type: "Button",
        props: { label: "Approve" },
        on: { press: { action: "approve", params: {} } },
        children: [],
      },
    },
  },
};

/** What the model says to each of the person's words, and what it asks. */
const lines: readonly { on: string; text: string; input?: unknown; slow?: boolean }[] = [
  { on: "One more thing", text: "I also did the one more thing." },
  { on: "Deploy it", text: "One question first.", input: question },
  { on: "Count", text: Array.from({ length: 200 }, (_, n) => `${n}`).join(" "), slow: true },
  { on: "Your turn stopped", text: "I went on." },
];

const script = (asked: Asked) => {
  const last = asked.messages.findLast((each) => each.role === "user")?.content ?? "";
  const blocks: Block[] = typeof last === "string" ? [{ type: "text", text: last }] : last;
  // Claude Code adds blocks of its own: the person's words start their block.
  const line = lines.find(({ on }) => blocks.some((b) => b.text?.trim().startsWith(on)));
  if (line) return line;

  const result = blocks.find((block) => block.type === "tool_result");
  return { text: result ? `The tool gave ${JSON.stringify(result.content)}` : "Fine." };
};

/** The blocks of a call, as the stream sends them. */
const callEvents = (name: string, input: unknown) => [
  {
    type: "content_block_start",
    index: 1,
    content_block: {
      type: "tool_use",
      id: `toolu_${crypto.randomUUID().replaceAll("-", "")}`,
      name,
      input: {},
    },
  },
  {
    type: "content_block_delta",
    index: 1,
    delta: { type: "input_json_delta", partial_json: JSON.stringify(input) },
  },
  { type: "content_block_stop", index: 1 },
];

const refuse = () => {
  const error = { type: "overloaded_error", message: "Overloaded" };
  return Response.json({ type: "error", error }, { status: 529 });
};

export function listenAnthropic() {
  const requests: Asked[] = [];
  /** The keys that came, each once. */
  const keys = new Set<string | null>();
  /** While `on`, the API is overloaded. */
  const full = { on: false };

  const answer = async (request: Request): Promise<Response> => {
    if (new URL(request.url).pathname !== "/v1/messages") {
      return Response.json({ input_tokens: 1 });
    }
    keys.add(request.headers.get("x-api-key"));
    const asked = (await request.json()) as Asked;
    const tool = asked.tools?.find((each) => each.name.endsWith("ui_ask"));
    // A call with no tools is Claude Code's own side work, such as a title.
    const { text, input, slow }: { text: string; input?: unknown; slow?: boolean } = script(asked);
    const calls = input && tool ? callEvents(tool.name, input) : [];
    if (tool) requests.push(asked);

    const message = {
      id: `msg_${crypto.randomUUID()}`,
      type: "message",
      role: "assistant",
      model: "scripted",
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    };
    const events: { type: string; [key: string]: unknown }[] = [
      { type: "message_start", message },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      ...(text.match(/\s*\S+/g) ?? []).map((piece) => ({
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: piece },
      })),
      { type: "content_block_stop", index: 0 },
      ...calls,
      {
        type: "message_delta",
        delta: { stop_reason: calls.length ? "tool_use" : "end_turn", stop_sequence: null },
        usage: { output_tokens: 1 },
      },
      { type: "message_stop" },
    ];
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      async start(out) {
        try {
          for (const event of events) {
            out.enqueue(encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));
            await Bun.sleep(slow ? 20 : 2);
          }
          out.close();
        } catch {
          // The program was killed in the middle of the reply.
        }
      },
    });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  };
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch: (request) => (full.on ? refuse() : answer(request)),
  });
  return {
    url: `http://localhost:${server.port}`,
    requests,
    keys,
    full,
    stop: () => server.stop(true),
  };
}
