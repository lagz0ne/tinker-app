# tinker-app

A Tinker app on TanStack Router and `Bun.serve`.
Vite bundles the browser half. Bun runs the
server half.

Bun is the one runtime. Vite runs on it too
(`bun --bun vp`). No Node is needed: CI runs
every gate with `node` on the path set to fail.

Versions:

- Bun 1.5.0 (CI installs it from npm).
- `@tinkered/*` 0.54.

## Start an app

```bash
bunx degit lagz0ne/tinker-app my-app
cd my-app && bun install
```

Pin a release with `#vX.Y.Z`:

```bash
bunx degit lagz0ne/tinker-app#v0.33.0 my-app
```

## Run

```bash
bun run dev    # Vite + bun --hot
bun run check  # tsc, tests, build, checks
bun run build  # page bundle, then one binary
bun run start  # the built server
```

`dev` is `tinker dev`. It runs two halves:

```text
browser
   |
Vite :5173   page, Fast Refresh
   |  /rpc (socket), /api
bun --hot :3001   cmds/host.ts
```

- The socket in dev is Bun's own, as when
  built.
- `PUBLIC_ORIGIN` is Vite's origin in dev.
- Fast Refresh keeps state when a component
  lives in its own module.

`dev` and `start` need three telemetry keys:

- `OTEL_SERVICE_NAME`
- `VICTORIA_TRACES_URL`
- `VICTORIA_LOGS_URL`

A missing one exits 78.
`.env.example` lists the safe defaults.

A hang-up (SIGHUP) stops the host with exit
129, as SIGTERM does. So `nohup bun run start &`
stops when its shell exits. Use `setsid` or a
process manager (systemd, Docker) instead.

Behind a TLS proxy, set `PUBLIC_ORIGIN` (such
as `https://app.example`). rpc calls and tab
telemetry must then come from that origin.

## Checks

`bun run check` runs tsc, the tests,
`check:orders`, the build, then `check:routes`.

`bun run test` is `bun --bun vp test`. It has
two projects in `vite.config.ts`:

- `server`: `tests/*.test.ts`, on the Bun
  runtime, so `bun:*` imports work.
- `browser`: `tests/browser/*.test.tsx`, in a
  real Chromium (Vitest browser mode,
  Playwright).

`bun run check:style` is `bun --bun vp check`: oxfmt
and oxlint, with rules in `vite.config.ts`.

`bun run check:plain` runs `tinker check`
(`@tinkered/cli`), on Bun (`bun --bun`). It
runs the types stage, then the rules stage.
Each finding prints its rule id and its fix:

```text
src/a.tsx:3 tinker/react-state `useState`: …
  Right: a `data` cell, read with `useData`.
  more: tinker skill load @tinkered/react#react

tinker check: rules failed.
```

Only `tinker check: OK` says the code is done.

- `tinker/cast`: no `as` but `as const`, no `!`,
  no `any`, in `src/`.
- `tinker/kind`: a `switch` on a call's `kind`
  has a case for each kind, and no `default`.
- `tinker/plain`: no plain helper functions.
  Every function is an operation or a capsule
  hook. `cn` is exempt.
- `tinker/one-wire`: a page file calls no
  `fetch` or `WebSocket`; the rpc client does.
- `tinker/react-state`: a page file calls no
  `useState`, `useReducer` or `useEffect`.
- A value computed from cells is a Core
  `resource` with a `config`, read with
  `useData(total({...}))`.
  It needs no `useMemo`: each reader of one
  config shares one value.

The app's own exceptions are in
`tinker.json`, each with its reason:
the entry functions in `tinker/base`, which
run before any scope.

### Three ways to test a feature

- **By example** (`tests/*-feature.test.ts`): one
  story, written by hand.
- **By model** (`tests/*-model.test.ts`,
  fast-check): random runs of calls on the real
  feature. After each call, the answer and the
  cells must equal a small model of plain data.
  A run that fails is cut to its shortest form.
- **By every order** (`tests/models/*.tla.ts`,
  tla-ts, `bun run check:orders`): each order of a
  few calls on the model, with a rule checked
  after every step: "no move is lost", "nobody
  outside a team changes it".

The model joins the last two. tla-ts shows that
the rules hold in the model, and fast-check shows
that the feature does what the model does:

```text
tests/models/issues.ts       the model
        |            |
issues.tla.ts    issues-model.test.ts
every order      the real board, three tabs
```

For a new feature, copy
`tests/todo-model.test.ts`: its model is an array.
Add a model file and a `.tla.ts` file when the
feature has rules between people. A new op with
no line in the model test is a type error.

- tla-ts cannot run a socket or a timer, so it
  reads the model, not the feature.
- Keep its bounds small. The issue board's 807
  states take 10 s; three people in place of two
  take minutes.
- When a run fails, fast-check prints a seed.
  Pass it as `{ seed }` to run the same calls.

## For agents

`AGENTS.md` tells an agent how to work here.
The Tinker rules ship in the packages as
skills (`@tanstack/intent` lists and loads
them), at the installed version:

```bash
bunx intent list
bunx intent load @tinkered/core#core/operation
```

`.github/workflows/gates.yml` runs all three
on each push to `main`, and weekly.

## One build: a binary

`build` is `tinker build`, then `check:routes`.
`build` in `tinker.json` names its parts.

- **The page:** Vite makes `dist/client`.
  `tinker()` in `vite.config.ts` gives it the
  root, the output folder and the page guard.
- **The server:** Bun makes one file,
  `dist/server`, from `cmds/host.ts` and the
  telemetry worker. The page's files are inside
  it, as `pages` from `@tinkered/bun/pages`.
  Nothing is read from disk.
- **Bytecode:** the server starts in about half
  the time.
- **Shortcuts:** the build reads the app's graph.
  A call with no hook around it takes one run in
  place of three. `dist/linked.ts` lists them.
- **`.sql` files:** `scripts/reylo-plugin.ts` puts
  the queries and the migrations in the binary.
- `start` runs `dist/server`, from any folder.

The build stops when the page holds server code:
a `*.server.ts` file, or a `node:` or `bun:`
import. The name is the only rule: a server
module that imports no builtin, such as a module
resource that loads a server package, must end
in `.server.ts` (`modules.server.ts`).

It also stops when the page or the server holds
test code: `@tinkered/core/testing` or a
`*.testing.ts` file. See "Test tooling" below.

## Test tooling: a test capsule

A capsule's author ships its test tooling as a
plain capsule (Core ADR 0131). Put it in a
`*.testing.ts` file. Only tests import it.
Its label is `<capsule>.testing`.

```ts
// auth.testing.ts
import { capsule } from "@tinkered/core";

export const authTesting = capsule({
  label: "auth.testing",
  exports: { signInAs },
});
```

```ts
// auth.test.ts
await using app = createScope({
  capsules: [auth({ api: fakeApi() }), authTesting],
});
await app.run(authTesting.signInAs, { input: ANN });
```

- A root with capsules answers each call with a
  promise (Core ADR 0128). A call made during
  start waits for start.
- Code that wants a `Scope.Handle` takes the
  started one: `const live = await app.ready`.
  Its sync calls stay sync.
- Lint makes `no-floating-promises` an error,
  so a call you forgot to await fails `check`.
- `await using` closes the scope at the end of
  the test.
- `build` fails if a prod file imports a
  `*.testing.ts` file.

## A feature: one folder, no barrel

An app is a set of features. Each feature is
one folder in `src/`:

```text
src/todo/
  contract.ts     todoBoard + todoApi
  ops.server.ts   the server's ops
  todo-list.tsx   the page
  index.ts        the capsule: todo
```

```ts
export const todo = capsule({
  label: "todo",
  exports: { board: todoBoard, api: todoApi },
});
```

- `board` is remote data: the live read.
  `todo.board.todos` is a read view, so
  only the feature's own ops write it.
- `api` is rpc: every change is a call.
- A file is imported by its own path:
  `@/todo` for the capsule,
  `@/todo/todo-list` for the page,
  `@/todo/ops.server` for the server's ops.
- No file re-exports another (no barrel,
  ADR 0160). `tinker check` finds one as
  `tinker/barrel`.
- A page build refuses a `.server.` file
  (`pageGuard()`, ADR 0160).
- The cmds install the board and api:
  `todo.board({ serve: true })` and
  `todo.api({ implement: todoOps })` on
  the server; `todo.board({ read })` and
  `todo.api({ remote })` in the tab.

## Routes: a file each, split by itself

Each file in `src/routes` is a route (TanStack's
file-based routes):

```text
src/routes/
  __root.tsx
  index.tsx              /
  todo.tsx               /todo
  issues.$team.tsx       /issues/$team
  issues.$team.$id.tsx   the thread inside it
```

```tsx
export const Route = createFileRoute("/todo")({
  component: TodoList,
});
```

- The router plugin writes `src/routeTree.gen.ts`
  and puts each `component` in a file that loads
  with the route. There is nothing to add by hand.
- So the start code stays small: 50 more pages
  took it from 146 to 149 KB gzip. With no split
  it is 220 KB.
- `bun run check:routes` fails the build when a
  route puts its page in the start code. It
  happens when the route file exports its page, or
  its loader imports it.
- `tinker check` holds the whole start code to a
  budget, 170 KB gzip.
- A link loads the route's code and runs its
  loader on hover, before the click.

### The server draws the first screen

The built server draws each route's first screen
(TanStack Router's SSR), and the tab takes it over:

```text
GET /todo
   |
its row in the table reads the data
   |
page.draw      the tab's own capsules and routes
   |
HTML + the data
   |
the tab starts its boards from that data,
then the socket keeps them live
```

A route that shows data has a row that reads it
(`cmds/page.server.tsx`):

```ts
const todoPage = operation({
  label: "page.todo",
  depends: { draw: drawPage, list: todo.board.todos },
  run: ({ draw, list }) =>
    draw.run({ input: { todos: [...list.get()] } }),
});

"GET /todo": todoPage,
"GET /*": anyPage,
```

- To add one: a field in `firstData`, the board's
  `initial` in `pageCapsules` (`cmds/page.tsx`), and
  the row.
- A render can show only what its row read. It
  has a root of its own, so a view cannot reach
  the server's cells. A part with no row is drawn
  as "Loading.", and the tab asks for it.
- A row for private data depends on its guard, as
  any route's operation does.
- A loader's call goes over rpc with the caller's
  cookie, through each guard.
- A draw that fails sends the empty page, and the
  tab draws it. Dev does the same: Vite serves the
  page.
- Measured on a simulated slow phone (100 ms
  round trip, 1.6 Mbit/s, CPU 4 times slower): the
  first content shows at 0.75 s. Drawn in the tab,
  1.5 to 2.1 s. The page answers a tap at 1.6 s in
  both, and `/todo` at 1.7 s, not 2.2 s.
- It costs the server about 1 ms a page, and the
  start code 4 KB gzip.

## A second feature: the issue board

`src/issues/` is a team board at `/issues`.
It shows keyed data with a guard.

- Issues are keyed `{ teamId, id }`.
- Comments are keyed `{ teamId, issueId, id }`.
- A tab reads one team:
  `issues.board.issues.where({ teamId })`.
- Every key starts with `teamId`, so one
  `onStart` hook guards every part.
- A part has its own state:
  `useData(issues.board.status(read))` is
  `pending`, `ready` or `fault`.
- A non-member's read is refused. That is
  the server's answer, so the client does
  not ask again by itself. "Try again"
  runs `issues.board.invalidate` with the
  part, so a person added later sees the
  team. Only a broken link heals by itself.
- The guard reads its part, typed:
  `issueBoard.part(input)?.teamId`.
- A move names the version it saw. A newer
  version answers `stale`, as output.
- Sign-in is a demo (`demoSignIn`): the
  server trusts a name in each message's
  meta (`whoMeta`). So any client can be any
  user. Do not serve it. A real app checks a
  secret that only the server can match, such
  as a session cookie or a bearer token.
- Every cell is served. A cell that is not
  served is a copy per session, so a
  call's write to it ends with the call.
  `cell.atScope.controller` writes the root.
- Choose the key from the reads, as a table's
  primary key: each read is some fields of
  the key, and the guard's field is in it.
- A fault says who spoke (`Fault` in
  `board.tsx`): `from` is `"server"` or
  `"local"`.
- The server's answer: `refused` says why,
  `missing` says the page is old, the rest
  shows a ref. The same ask gives the same
  answer, so nothing asks again.
- `link` is local: no answer. A read is
  asked again by itself. A call is not.
  `sent: false` means nothing left. Else
  the call may have run, so the page says
  "It may be saved" and the person looks.
  The ref is the trace id; the cause is in
  that trace on the server.
- A server that goes away ends the open
  reads as `link`: the board says "Offline.
  Trying again." in place of the form.
- A throw in a transport is a bug, not
  `link`: it shows as `failed`, from local,
  with the cause in the log.
- An op that writes two cells checks first
  and writes last, with no `await` between
  the writes. Cells have no transaction; a
  store has one.
- The data is in memory: a restart loses it.
  A real app keeps it in a store, behind a
  `load`.

```ts
issues.board({
  serve: true,
  onStart: [demoSignIn, membersOnly],
});
```

## rpc and remote data: two wires, one path

The decision: `docs/decisions/remote-data-and-rpc.md`.
The client and the server run the same handle.

- `src/greet/contract.ts`:
  `greetApi = rpc({ greet: {...} })`.
  A key has an `input` and an `output` shape.
- `src/greet/greet.server.ts`: the work.
- `cmds/server.ts`: `greet.api({ implement })`;
  `http.server({ path: "/rpc", services })`
  owns the path and the routes, and
  `ws.server({ server: rpc })` attaches the
  socket to it (ADR 0215).
- `cmds/browser.tsx` picks the wire per
  feature:
  - `greet.api({ remote: http.client })`: the
    greeting is for a guest, one POST. The
    home page opens no socket.
  - todo and issues read live parts:
    `ws.client`. The socket opens at its
    first message.
- Measured on the built server: `/` opens 0
  sockets, `/todo` opens 1.
- An HTTP call needs `x-meta`, and a POST from
  a foreign `Origin` gets 403.
- A key with no implementation fails start
  with `MissingConfig`.
- A failure is a fault from a fixed set:
  `refused`, `failed`, `invalid`, `encode`,
  `decode`, `link`. `greet.api.fault.is(e)`
  tells.
- A server throw is `failed`. Its cause stays
  in the server log.
- `remoteData({ cells })` reads server cells
  on the client. `board.faults` holds each
  key's last fault, as data.
- A socket frame over `maxPayload` (1 MiB
  unset) closes the socket (1009).
- A socket from a foreign `Origin` gets 403.
- Bytes go on their own POST beside the
  socket: see "Bytes, in code".
- `memory` is the same protocol in one
  process, for tests.
- Two services with one address fail the
  start with `DuplicateAddress`. The fault
  names both. Rename one cell. `strict: false`
  on `ws.server` or `memory.server` lets the
  first in the list win, with a warning.

- Each implementation runs in its own layer
  (a call with a `signal`). A `tx` it joins
  commits when it returns, and rolls back
  when it throws.

### The layers

- transport: text (`http`, `ws`, `memory`).
- protocol: codec, envelope, faults, the
  lifecycle's hooks. Shared code, not a
  capsule.
- rpc and remoteData: values.

### rpc, in code

One definition, both sides:

```ts
export const api = rpc({
  greet: {
    input: z.object({ name: z.string() }),
    output: z.object({ text: z.string() }),
  },
});
```

The server installs it with `implement`:

```ts
capsules: [
  api({ implement: { greet: greetHere } }),
  ws.server({ path: "/rpc", services: [api] }),
],
```

The tab installs it with `remote`:

```ts
capsules: [
  ws.client({ url: "wss://app.example/rpc" }),
  api({ remote: ws.client }),
],
```

An op calls `api.greet` the same way on
either side.

### Bytes, in code

A file is one field of a key's input:

```ts
"file.put": {
  input: z.object({
    name: z.string(),
    file: bytes(z.custom<RpcBody>(), {
      max: 10 << 20,
    }),
  }),
  output: z.object({ id: z.string() }),
},
```

- The tab passes a `Blob` (a `File`).
- The key then goes as `POST /rpc/file.put`.
- The rest of the input rides in `x-input`.
- The implementation gets `file`: read it
  once, with `bytes()`, `text()` or
  `stream()`. It is read only then.
- `types` lists the content types it takes
  (`application/octet-stream` unset). A Blob
  of another type goes as the first one.

The server checks, before one byte is read:

- 404: the key has no bytes field.
- 403: a foreign `Origin`.
- 400: no `x-input` (a cross-site form
  cannot set it without a preflight).
- 431: `x-input` or `x-meta` over 2 KiB.
- 415: a type the key does not list.
- 413: `Content-Length` over `max`.
- 503 + `Retry-After`: `maxUploads` (8) run.

Then:

- `onStart` runs first: a refusal never
  reads the body.
- The stream is counted: past `max` is 413,
  whatever `Content-Length` said.
- `uploadDeadline` (5 min) cuts a slow body.
- Bun's `maxRequestBodySize` is the largest
  `max` (1 MiB at least): `cmds/server.ts`.
- `memory` carries the Blob as it is.

### remoteData, in code

The passed cell is a shape. Each definition
makes its own cells:

```ts
const todos = data({ initial: [] as string[] });
export const board = remoteData({ todos });
```

- Server: `board({ serve: true })`. An op
  writes `todos.controller`; the capsule
  copies the write and pushes it.
- Tab: `board({ read: ws.client })`, then
  `useData(board.todos)`. Read only.
- `board.faults`: each key's last fault, as
  data. A read never throws.

### A keyed cell: one member per change

The todo list is keyed. A write sends the
member it changed, not the list:

```ts
const todos = data({
  label: "todo.list",
  mode: "keyed",
  parse: todo,
  key: (t) => ({ id: t.id }),
});
```

- Read all: `todo.board.todos.where({})`.
- Read one: `todo.board.todos.of({ id })`.
- Read a window: a second argument names an
  order and a limit. The store sorts and
  cuts, not Core:

```ts
useData(board.tasks.where(
  { project },
  { order: "-created", limit: 50 },
));
```

- A window needs a `load` op. Its input is
  the part and the window as one value. A
  board with no `load` fails a window.
- A new window starts `pending`, with no
  rows. A signal in the part asks the whole
  window again.
- The list maps ids to `<TodoRow id />`.
  Each row reads `of({ id })`, so a toggle
  draws one row.
- A part inside a part in use opens no new
  stream: it rides that one.
- Write on the server: `set`, `update`,
  `delete` on `todos.controller`.
- Data in a database: give the board a
  `load` op. A projector reads the store's
  notices and calls `invalidate`.
- A store with no notices tells a second
  client only through the op: it calls
  `invalidate` after its commit.
- Guide: tinkered `docs/keyed-projector.md`.

### remoteData per project: `config`

A definition takes a `config` of your own
tags, as a capsule does. Each becomes a tag
on the instance:

```ts
const board = remoteData(
  { tasks },
  { config: { project: projectTag } },
);
```

- Tab: bind it where it fits, on the root,
  a session, or a namespace:
  `createSession({ tags:
[board.project("p1")] })`.
- That session reads p1's list. Two
  sessions on p1 share one watch.
- Server: `board({ serve: true, fill })`.
  `fill.tasks` is an op that reads
  `board.project` and gives the first value.
- A write runs in a call tagged with the
  project. It pushes to that project only.
- A keyed write with no project bound fails
  with `MissingTag` before it runs.
- The tag's own `parse` checks the value on
  the server; a `use` step there sees the
  parameter in its input.
- A watch's text is at most 2 KiB
  (`watchTextMax`), on every transport.

### The lifecycle: hooks and `refused`

A hook is a plain operation on one of the
hook shapes: `hook.start`, `hook.success`,
`hook.error`, `hook.finish`. Core has them:
`const { hook } = transport`. A capsule lists
them, and a list runs in order. `onStart`
binds the caller, or says no with `refuse`:

```ts
const signedIn = operation({
  label: "signedIn",
  input: hook.start,
  depends: { who: principal },
  run: async ({ who }, { input }) =>
    who
      ? { tags: [user(who)] }
      : input.refuse({ signIn: true }),
});
```

- `onStart: [signedIn]` on `api(...)` runs
  for every key, on either side.
- `implement: { key: { run, onStart } }`
  adds to it for one key. `inherit: false`
  drops the capsule's lists.
- A refusal is the `refused` fault, with its
  payload (as HTTP 401/403), and `onError`
  does not run.

`onError` may let the error stand, refuse, or
answer a value: recovery.

```ts
const refusedAsFault = operation({
  label: "refusedAsFault",
  input: hook.error,
  run: async (_, { input }) =>
    input.refuse({ kind: Object(input.error).kind }),
});
```

`onSuccess` gets the output the output shape
has already checked: a field the schema
strips never reaches it. A stream has no
one output, so `onSuccess` does not run for
it.

`onStart` may leave a context for the later
hooks, and `onFinish` reads the outcome:

```ts
const timing = operation({
  label: "timing",
  input: hook.start,
  run: async (_, { clock }) => ({
    context: { t0: clock.currentTimeMillis() },
  }),
});
const timed = operation({
  label: "timed",
  input: hook.finish,
  run: (_, { input, clock, log }) =>
    log.info("call", {
      key: input.key,
      ms: clock.currentTimeMillis() -
        Number(input.context.t0),
      outcome: input.outcome.kind,
    }),
});
```

`retry` names fault kinds and counts:
`{ link: 2 }` runs the work again at most
twice after `link` faults. Only the work runs
again; the hooks run once. No default: a
write is never sent twice.

```ts
api({
  remote: ws.client,
  retry: { link: 2 },
  onStart: [signedIn],
  onError: [refusedAsFault],
  onFinish: [timed],
});
```

remoteData still takes a `use` list for now:
its half of the lifecycle is an open point.

### Tests: the memory transport

The same protocol in one process. `memory`
comes from `@tinkered/core/testing`. A peer is
a started scope, so wait for `ready`:

```ts
const server = await createScope({
  capsules: [
    board({ serve: true }),
    memory.server({ services: [board] }),
  ],
}).ready;
const tab = await createScope({
  capsules: [
    memory.client({ peer: server }),
    board({ read: memory.client }),
  ],
}).ready;
```

### A write that must outlive its call

Core 0.12.0: the edge picks the layer. A
token cache that `renew` fills in a call
with a `signal` writes the root:

```ts
depends: { t: token.atScope.controller },
```

- `cell.controller`: the caller's layer.
- `cell.atNamespace.controller`: the root,
  in the caller's namespace.
- `cell.atScope.controller`: the root, no
  namespace.

The client sends a W3C `traceparent` in each
message's meta, so the server's span is the
child of the client's `ws.send` span.

## Database: Reylo

Plain SQL files, typed by Reylo from a live
dev database (TypeScript 7.1 content
mappers). Three capsules, bottom to top:

```text
driver      bunSqlite / nodeSqlite
  -> queries  notesSql({ db, tx })
  -> feature  notes()
```

- A driver capsule owns the client. Each
  one exports `db`, `tx` and `migrate`:
  - `bunSqlite`: `bun:sqlite`.
  - `nodeSqlite`: `node:sqlite`.
- Start runs Reylo Migrate on the writer,
  before the later capsules start.
- A queries capsule is written for you, one
  per `queries/` folder, one operation per
  `.sql` file. It takes the driver's `db`
  and `tx` in two slots.
- A query that writes runs on `tx`; a read
  runs on `db`.
- Its input check comes from the column:
  an `integer` param is `z.int()`.

In a cmd:

```ts
const sqlite = bunSqlite({ file: "app.db" });
capsules: [
  sqlite,
  notesSql({ db: sqlite.db, tx: sqlite.tx }),
  notes(),
],
```

In a test, swap the driver:
`nodeSqlite({ file })`, or `bunSqlite()` for
`:memory:`. The queries never change.

A query, `src/notes/queries/vote_note.sql`:

```sql
update notes set votes = votes + 1
where id = :id
returning id, votes
```

An operation calls it:

```ts
depends: { vote: notesSql.voteNote },
run: async ({ vote }, { input }) => {
  const row = await vote.run({ input });
  if (!row) return { kind: "gone" as const };
  return { kind: "voted" as const };
},
```

- The row type comes from the database:
  `{ id: number; votes: number } | null`.
- A wrong column fails the type check at
  its line in the `.sql` file.

The dialect is checked twice:

- Types: a slot takes `{ dialect: "sqlite" }`
  only, so a Postgres driver is a type
  error.
- Start: the queries capsule asks each slot
  for its dialect, then runs a statement
  only SQLite runs. A wrong client fails
  start with `DriverDialect`.

Read and write:

- Read on `db`. It takes no write turn, and
  it sees committed rows only.
- In a request that wrote, read through
  `tx`. `db` sees that write only after the
  commit.
- On a file, `db` is a read-only reader: a
  write on it throws. `:memory:` has one
  connection, so test a write path on a
  file.
- Make tables `strict`: SQLite then refuses
  a value of the wrong kind, as `'abc'` in
  an `integer` column.

Transactions follow Spring's propagation
words, with a session as the boundary:

- **Join** (default): an op on `tx`. Every
  op and subflow in one session shares one
  transaction.
- **Own**: run a subflow with `signal`. It
  gets its own session, so its own
  transaction. It commits even if the
  caller fails later. The caller must not
  hold `tx` itself (SQLite has one writer:
  that would wait forever).
- **Boundary**: a transaction needs a
  session that a call owns: a request, an
  rpc call, a call with `signal` or `tags`,
  or `createSession()`. A plain root run
  that touches `tx` fails with
  `TransactionNeedsSession`.
- At the session's end: success commits;
  a failure rolls back. A forced close
  rolls back; a graceful close commits.

Change the schema:

1. Edit `reylo/schema.sql`.
2. `bunx reylo migrate new <name>` writes
   the migration. Commit it.
3. `bun run db:dev` applies it to `dev.db`,
   the database the types come from.
   `bun run dev` runs it first.
4. Add or edit a `.sql` file, then
   `bun run db:generate`. Commit the
   `index.gen.server.ts` it writes. CI
   fails when it is out of date.

- Start applies the migrations in dev and
  in prod, from the same files.
- `bun run build` puts the queries and the
  migrations in the binary
  (`scripts/reylo-plugin.ts`).
- The type check needs the dev database:
  run `bun run db:dev` once after a clone.

## Where things are

- `cmds/server.ts`: the root. The `serve`
  capsule goes first: it listens once the
  socket and the table have started.
  `/api/*` and `/rpc/*` go to the handlers.
  Built, `paths` adds every page.
- `cmds/pages.ts`: the client files in the
  binary, as `serve`'s pages.
- `cmds/page.tsx`: the page's capsules and router,
  for the tab and for the server's draw.
- `cmds/page.server.tsx`: `page.draw`, and the
  rows that read each page's first data.
- `cmds/browser.tsx`: the tab root.
- `src/routes/`: a file for each route.
- `cmds/host.ts`: `run(main)`
  from `@tinkered/bun`, the host. It owns the
  signals and the exit code.
- `tinker/base/main-host.ts`: `runMain`, the
  host for a command with no port, such as an
  import. Same exit codes as `run`.
- `rpc(contracts)`, `remoteData(cells)` and
  `transport` (the envelope, the faults, the
  codec) come from `@tinkered/core`.
- `@tinkered/bun/client`: `ws.client`;
  `@tinkered/bun`: `ws.server`. One socket per client. The
  messages of one tick go as one frame, both
  ways.
- `memory` from `@tinkered/core/testing`: the
  in-process transport, for tests.
- `tinker/components/requests`: the `routes`
  capsule. A route is any operation. A stream
  route calls `routes.reply` with its Response,
  then runs until the body ends.
  A subflow the op does not await gets its
  signal aborted when the run ends. To keep
  work going past the reply, use `reply` and
  await the work in the op.
  Only the first reply counts. A second
  `reply` is dropped. A Response the op
  returns after `reply` is dropped, and its
  body is cancelled.
  Close or error a reply stream in a
  `finally`: if the op throws first, the
  client waits for the 60 s idle timeout.
- `tinker/components/telemetry`: the sink
  capsules. The tab's batch route runs quiet
  (`routes.ns`): taking a batch makes no span
  or log line, a refused one included.
  A send the collector did not take is tried
  again as OTLP says. After 408, 429, 502,
  503, 504 or no answer the queue waits 1 s,
  then twice as long each time, up to 60 s.
  A longer `Retry-After` is honoured, up to
  60 s. A batch refused with any other status
  is dropped and counted in `dropped`.
  `sampleRatio` (0 to 1, default 1) on a
  telemetry capsule sends that share of the
  traces. The choice comes from the trace id,
  as in OpenTelemetry's `ProbabilitySampler`,
  so a trace is kept whole. A span that
  failed is always sent. Each log line is
  sent.
  In a tab the queue sends every 5 s, and at
  once while a full batch waits: 64 records
  or 32,000 B. When the page is hidden it
  sends all it holds. `hide` on
  `telemetry.browser` says when that is; set
  it to listen to something else. A tab's
  span makes one record, the span: the tab
  sends no `core.span` log line.
- `tinker/components/bun-sqlite`,
  `node-sqlite`: the SQLite driver capsules.
- `reylo/`: the schema and its migrations.
- `src/notes`: the database example: its
  `.sql` files, the queries capsule written
  from them, and the feature's operations.
- `scripts/`: `check-client`, `check-routes`,
  `sql-ops` (the queries capsule writer),
  `build-server`.
- `tests/models/`: the features' models, and the
  tla-ts files that check their rules.
- `tests/`: test files for rpc, remote
  data, the transports, routes, trace, health,
  notes (the database) and telemetry ingest,
  plus `tests/main-host.test.ts` (the
  host), `tests/server.test.ts` (the server
  command) and `tests/build-client.test.ts`
  (the client build).
- The idle test holds a stream quiet for 16 s.
  Bun checks idle timeouts about every 4 s, so
  a shorter gap passes without the fix.

Components in `tinker/components/` are plain
folders. Edit them in place. There is no
`tinker` CLI, registry or `components.lock`
any more.

## Known limits

- Bun HMR breaks TanStack Router (a null module
  in `router-core`), so HMR is off. Reload the tab
  after an edit.
- The server's draw sends the page whole. It does
  not stream a slow part later.
- Bun 1.5 runs `Bun.serve` in production mode
  unless told. `cmds/server.ts` passes
  `development` from `NODE_ENV`, so `dev` keeps
  the dev mode.
- The tab does not check a reply's shape.

## Releases

This repo only: after green gates on `main`, CI
tags `v<version>` from `package.json`, when that
tag is missing. Bump `version` to release. In a
copy, `release.yml` skips; delete it if you like.
`trunk-status.yml` opens an issue when your own
`main` goes red; delete it if you do not want it.

## Where Start went

Start, the loop, the Start apps and the `tinker`
CLI were removed on 2026-11-01.
They live in the tag `start-archive`.
`main` is the only branch.
Old versions live in tags: `small-v*`,
`demo-v*`, `start-v*`, `start-archive`.

```bash
git checkout start-archive
bunx degit lagz0ne/tinker-app#start-archive old-start
```
