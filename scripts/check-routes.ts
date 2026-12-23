/**
 * Fails when a route puts its page in the start code: every visitor then pays for it, and the
 * start grows with each route. The router plugin splits a route's `component` by itself, but not
 * one that the route file exports, or that its loader imports too. It reads the module list of
 * the client build (`dist/client-meta.json`) and walks the imports that load at start.
 */
const [metafile = "dist/client-meta.json"] = Bun.argv.slice(2);

const { inputs } = (await Bun.file(metafile).json()) as {
  inputs: Record<string, { imports: { path: string; kind: string }[] }>;
};

const isRoute = (path: string) => path.startsWith("src/routes/") && !path.includes("__root");
const isView = (path: string) => /^src\/(?!routes\/).+\.tsx$/.test(path);

/** Every module that loads with these ones, in the order it is reached; `stop` ends a branch. */
const startOf = (from: string[], stop: (path: string) => boolean) => {
  const seen = new Set(from);
  for (const path of seen) {
    if (stop(path)) continue;
    for (const target of inputs[path]?.imports ?? []) {
      if (target.kind === "import-statement") seen.add(target.path);
    }
  }

  return seen;
};

/** What the page needs on every route: a view that the root draws belongs here. */
const shared = startOf(["cmds/browser.tsx"], isRoute);
const routes = [...shared].filter(isRoute);

const late = routes.flatMap((route) =>
  [...startOf([route], () => false)]
    .filter((path) => isView(path) && !shared.has(path))
    .map((path) => ({ route, path })),
);

for (const { route, path } of late) {
  console.error(`${route} puts ${path} in the start code.
  Fix: draw it in the route's \`component\`, and do not export that component.`);
}

if (!routes.length) console.error(`${metafile} names no route: is src/routes in the build?`);
if (late.length || !routes.length) process.exit(1);
console.log(`routes split: ${routes.length} routes, no page in the start code`);

export {};
