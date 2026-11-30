import { exits } from "@tinkered/cli/test";
import { createScope, data, operation, remoteData, rpc, tag, transport } from "@tinkered/core";
import { createMemory, makeTestClock, memory } from "@tinkered/core/testing";
import { afterEach, expect, test } from "vite-plus/test";
import { z } from "zod/mini";

import { routes } from "~/components/requests/index.server";

const { hook } = transport;

// Duke's case: an authed and an unauthed transport. The signed one depends on the principal;
// to get the principal, the client first asks the auth status over the public one.

const closers: Array<() => unknown> = [];

afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await c();
});

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

// ---- shared definitions
const principal = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("in"), who: z.string(), token: z.string() }),
  z.object({ kind: z.literal("out") }),
]);

const auth = rpc({ "auth.status": { input: z.null(), output: principal } });
const notes = data({ initial: [] as string[] });
const board = remoteData({ notes });
const api = rpc({ "note.add": { input: z.string(), output: z.number() } });

// ---- the server: ONE transport; the route table sends each address to its service.
// The public service reads the cookie; the signed services check the bearer token.
async function boot() {
  const sessions = new Map<string, string>(); // cookie sid -> who (a sign-in adds a row)
  const tokens = new Map<string, string>(); // bearer token -> who
  const user = tag<string>({ label: "user" });
  const statusOf = operation({
    label: "auth.status.do",
    input: z.null(),
    depends: { req: routes.request.required },
    run: ({ req }) => {
      const sid = /sid=([^;]+)/.exec(req.headers.get("cookie") ?? "")?.[1];
      const who = sid ? sessions.get(sid) : undefined;
      if (!who) return { kind: "out" as const };
      const token = `tok-${who}-${tokens.size}`;
      tokens.set(token, who);

      return { kind: "in" as const, who, token };
    },
  });
  const whoOf = (meta: Record<string, string>) =>
    tokens.get(/^Bearer (.+)$/.exec(meta.authorization ?? "")?.[1] ?? "");
  const bearer = operation({
    label: "bearer",
    input: hook.start,
    run: async (_, { input }) => {
      const who = whoOf(input.meta);
      return who ? { tags: [user(who)] } : input.refuse({ signIn: true });
    },
  });
  const add = operation({
    label: "note.add.do",
    input: z.string(),
    depends: { list: notes.controller, me: user.required },
    run: ({ list, me }, { input }) => (
      list.set([...list.get(), `${me}: ${input}`]),
      list.get().length
    ),
  });
  const server = await createScope({
    capsules: [
      exits({ file: process.env.TINKER_EXITS }),
      auth({ implement: { "auth.status": statusOf } }), // public: no hooks
      board({ serve: true, onStart: [bearer] }),
      api({ onStart: [bearer], implement: { "note.add": add } }),
      memory.server({ services: [auth, board, api] }),
    ],
  }).ready;
  closers.push(() => server.close());

  return { server, sessions, tokens };
}

// ---- the client command: two client sets to one server, as two sockets to one URL
// (Core 0.17.7).
const signed = createMemory();
let statusCalls = 0;

/** The signed transport's credentials: ask the public one who we are, then send the bearer. */
const credentials = operation({
  label: "credentials",
  depends: { status: auth["auth.status"] },
  run: async ({ status }): Promise<Record<string, string>> => {
    statusCalls++;
    const now = await status.run({ input: null });
    return now.kind === "in" ? { authorization: `Bearer ${now.token}` } : {};
  },
});

async function client(
  server: Awaited<ReturnType<typeof boot>>["server"],
  sid: string,
  clock?: ReturnType<typeof makeTestClock>,
) {
  const scope = await createScope({
    clock,
    capsules: [
      exits({ file: process.env.TINKER_EXITS }),
      memory.client({ peer: server, headers: { cookie: `sid=${sid}` } }),
      auth({ remote: memory.client }),
      signed.client({ peer: server, headers: { cookie: `sid=${sid}` }, meta: credentials }),
      board({ read: signed.client }),
      api({ remote: signed.client }),
    ],
  }).ready;
  closers.push(() => scope.close());
  return scope;
}

test("signed in: the auth check goes over the public transport; the rest carries the bearer", async () => {
  const { server, sessions } = await boot();
  sessions.set("s1", "duke");
  const duke = await client(server, "s1");

  expect(await duke.run(api["note.add"], { input: "hello" })).toBe(1);
  await tick();
  expect(duke.resolve(board.notes).get()).toEqual(["duke: hello"]);
  // A public call needs no principal: a guest asks it fine.
  expect(await duke.run(auth["auth.status"], { input: null })).toMatchObject({
    kind: "in",
    who: "duke",
  });
});

test("a guest: the public transport answers out; the signed calls are refused, the scope stays open", async () => {
  const { server } = await boot();
  const guest = await client(server, "nobody");

  expect(await guest.run(auth["auth.status"], { input: null })).toEqual({ kind: "out" });
  const add = await guest.run(api["note.add"], { input: "x" }).then(
    () => null,
    (e: unknown) => e,
  );
  expect(api.fault.is(add) && add.fault).toBe("refused");
  expect(guest.resolve(board.faults).get().notes?.message).toContain("notes: refused");
});

test("the guest signs in later: the next request asks again, and the board fills without a new scope", async () => {
  const { server, sessions } = await boot();
  const clock = makeTestClock();
  const ann = await client(server, "s2", clock);

  expect(ann.resolve(board.faults).get().notes?.fault).toBe("refused");
  sessions.set("s2", "ann"); // the user signs in (the cookie now names a session)
  expect(await ann.run(api["note.add"], { input: "now in" })).toBe(1); // the next call has the bearer
  clock.advance(10_000); // no back-off opens it again
  await tick();
  expect(ann.resolve(board.faults).get().notes?.fault).toBe("refused"); // ADR 0140: an answer
  await ann.run(board.invalidate, { input: { notes: {} } }); // the sign-in is the trigger

  expect(ann.resolve(board.faults).get()).toEqual({});
  expect(ann.resolve(board.notes).get()).toEqual(["ann: now in"]); // the watch opened with the bearer
});

test("the cost: one auth check per signed request (as tRPC headers()); caching it is the app's choice", async () => {
  const { server, sessions } = await boot();
  sessions.set("s3", "bo");
  const bo = await client(server, "s3");
  const before = statusCalls;
  for (let i = 0; i < 5; i++) await bo.run(api["note.add"], { input: String(i) });

  expect(statusCalls - before).toBe(5);
});
