import { capsule, operation, resource, tag } from "@tinkered/core";
import { z } from "zod/mini";

import { routes } from "~/components/requests/index.server";

import { journal } from "./journal.server";
import { digest } from "./lease.server";

// The model's door for a consumer from outside. The program sends its calls here with the key of
// its lease; we send them on with the real key. So the real key never leaves the server, and the
// key that a program can read ends with its lease (an LLM gateway, as Claude Code's docs have it).

/** The path of the door. The program puts the API's own path after it. */
export const gatePath = "/api/model";

/** The real key. With none set, the door answers that there is none. */
const key = tag<string>({ label: "gate.key", default: "", secret: true });
/** The API that has the models. */
const url = tag<string>({ label: "gate.url", default: "https://api.anthropic.com" });

/** Ends the calls that run when the server closes: the program sends them again. */
const stopping = resource({ label: "gate.stopping", factory: (_, { closing }) => closing });

/** What the program sent for us, or for one connection. The rest goes on as it is: the API gets
 * new headers with new versions. */
const ours = ["authorization", "x-api-key", "cookie", "host", "connection", "content-length"];

/** An error in the API's own shape, so the program shows it. `again`: it may send it again. */
const refusal = operation({
  label: "gate.refusal",
  input: z.object({ status: z.number(), message: z.string(), again: z.boolean() }),
  run: (_, { input: { status, message, again } }) => {
    const types: Record<number, string> = { 401: "authentication_error", 403: "permission_error" };
    const type = types[status] ?? "api_error";
    const headers = { "x-should-retry": String(again) };
    return Response.json({ type: "error", error: { type, message } }, { status, headers });
  },
});

const heldRow = z.nullable(z.object({ until: z.number() }));

/** Whether the key is of a lease that holds now. */
const admit = operation({
  label: "gate.admit",
  input: z.object({ given: z.string() }),
  depends: { store: journal.store, digest },
  run: ({ store, digest }, { input: { given }, clock }) => {
    const hash = digest.run({ input: given }).toString("hex");
    const held = heldRow.parse(store.keyed.get({ $hash: hash }));
    if (!held) return { kind: "gone" as const };
    // The next beat can still save it: the server was away, or the consumer was slow.
    return { kind: held.until > clock.currentTimeMillis() ? ("open" as const) : ("late" as const) };
  },
});

/** One call of the program to the model. */
const messages = operation({
  label: "gate.messages",
  depends: { request: routes.request.required, key, url, admit, refusal, stopping },
  run: async ({ request, key, url, admit, refusal, stopping }) => {
    const lease = admit.run({ input: { given: request.headers.get("x-api-key") ?? "" } });
    if (lease.kind === "gone") {
      const message = "This key's lease is over.";
      return refusal.run({ input: { status: 401, message, again: false } });
    }
    if (lease.kind === "late") {
      const message = "This key's lease waits for its next beat.";
      return refusal.run({ input: { status: 503, message, again: true } });
    }
    if (!key) {
      const message = "The harness server has no model key: set ANTHROPIC_API_KEY there.";
      return refusal.run({ input: { status: 403, message, again: false } });
    }

    const from = new URL(request.url);
    const headers = new Headers(request.headers);
    for (const name of ours) headers.delete(name);
    headers.set("x-api-key", key);
    const answer = await fetch(`${url}${from.pathname.slice(gatePath.length)}${from.search}`, {
      method: "POST",
      headers,
      body: request.body,
      signal: AbortSignal.any([request.signal, stopping]),
      // The bytes go through as they come: a stream stays a stream.
      decompress: false,
    });
    return new Response(answer.body, answer);
  },
});

export const gate = capsule({
  label: "gate",
  config: { key, url },
  exports: { messages },
});
