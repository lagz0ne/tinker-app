import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, expect, test } from "vite-plus/test";

// scripts/check-routes.ts reads the client build's module list and names each route whose page is
// in the start code. The router plugin writes the list's two forms: a page the route draws is a
// late import; a page the route file exports is not.

const folder = mkdtempSync(join(tmpdir(), "check-routes-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const now = (path: string) => ({ path, kind: "import-statement" });
const later = (path: string) => ({ path, kind: "dynamic-import" });

const check = async (inputs: Record<string, { imports: { path: string; kind: string }[] }>) => {
  const file = join(folder, `${crypto.randomUUID()}.json`);
  writeFileSync(file, JSON.stringify({ inputs }));
  const run = Bun.spawn([process.execPath, "scripts/check-routes.ts", file], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
    run.exited,
  ]);

  return { code, text: out + err };
};

const page = {
  "cmds/browser.tsx": { imports: [now("src/routeTree.gen.ts")] },
  "src/routeTree.gen.ts": {
    imports: [now("src/routes/__root.tsx"), now("src/routes/todo.tsx")],
  },
  "src/routes/__root.tsx": { imports: [now("src/shell/nav.tsx")] },
  "src/shell/nav.tsx": { imports: [] },
  "src/todo/index.ts": { imports: [] },
  "src/todo/row.tsx": { imports: [] },
  "src/todo/list.tsx": { imports: [now("src/todo/row.tsx")] },
};

test("a page that loads with its route passes; so does a view that every route shows", async () => {
  const todo = { imports: [later("src/todo/list.tsx"), now("src/todo/index.ts")] };

  expect(await check({ ...page, "src/routes/todo.tsx": todo })).toEqual({
    code: 0,
    text: "routes split: 1 routes, no page in the start code\n",
  });
});

test("a page in the start code fails, with the route and each view it brings", async () => {
  const todo = { imports: [now("src/todo/list.tsx"), now("src/shell/nav.tsx")] };
  const { code, text } = await check({ ...page, "src/routes/todo.tsx": todo });

  expect(code).toBe(1);
  expect(text).toContain("src/routes/todo.tsx puts src/todo/list.tsx in the start code.");
  expect(text).toContain("src/routes/todo.tsx puts src/todo/row.tsx in the start code.");
  expect(text).not.toContain("nav.tsx");
});

test("a build with no route in it fails: the check cannot pass on nothing", async () => {
  expect((await check({ "cmds/browser.tsx": { imports: [] } })).code).toBe(1);
});
