import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Plugin } from "vite-plus";

type Chunk = { fileName: string; isEntry: boolean; imports: string[]; moduleIds: string[] };

/** These files, and each file that loads with them. */
function withImports(chunks: Map<string, Chunk>, from: string[]) {
  const seen = new Set(from);
  for (const name of seen) for (const next of chunks.get(name)?.imports ?? []) seen.add(next);
  return seen;
}

/**
 * By route id: the files a route's page needs beyond the start code. The router plugin puts the
 * page in a module `<the route's file>?tsr-split=component`.
 */
function routeFiles(chunks: Map<string, Chunk>) {
  const entries = [...chunks.values()].filter((chunk) => chunk.isEntry);
  const start = withImports(
    chunks,
    entries.map((chunk) => chunk.fileName),
  );
  const routes: Record<string, string[]> = {};
  for (const { fileName, moduleIds } of chunks.values()) {
    const late = [...withImports(chunks, [fileName])].filter((name) => !start.has(name));

    for (const id of moduleIds.filter((path) => path.includes("?tsr-split="))) {
      const code = readFileSync(id.slice(0, id.indexOf("?")), "utf8");
      const route = /createFileRoute\(\s*"([^"]+)"/.exec(code)?.[1];
      if (route) routes[route] = late.map((name) => `/${name}`);
    }
  }

  return routes;
}

/**
 * A Vite plugin: after the client build, writes `dist/client-meta.json` in the shape of a Bun
 * metafile (`inputs`, each with its `imports`), so `check:routes` reads the bundler's own module
 * list. Paths are from the repo root, as Bun writes them. `preloads.json`, among the page's files,
 * has each route's own files: the server names them in the page it draws.
 */
export function clientMeta(root: string): Plugin {
  const base = root.replace(/\/$/, "");
  const local = (id: string) => (id.startsWith(`${base}/`) ? id.slice(base.length + 1) : id);

  return {
    name: "tinker:client-meta",
    apply: "build",
    generateBundle(_, bundle) {
      const outs = Object.values(bundle).flatMap((out) => (out.type === "chunk" ? [out] : []));
      const chunks = new Map(outs.map((out) => [out.fileName, out]));

      const inputs = Object.fromEntries(
        outs
          .flatMap((out) => out.moduleIds)
          .map((id) => {
            const info = this.getModuleInfo(id);
            const now = (info?.importedIds ?? []).map((path) => ({
              path: local(path),
              kind: "import-statement",
            }));
            const later = (info?.dynamicallyImportedIds ?? []).map((path) => ({
              path: local(path),
              kind: "dynamic-import",
            }));
            return [local(id), { imports: [...now, ...later] }];
          }),
      );

      // Beside dist/client, not in it: the binary embeds dist/client, and this list is no page file.
      mkdirSync(join(base, "dist"), { recursive: true });
      writeFileSync(join(base, "dist/client-meta.json"), JSON.stringify({ inputs }, null, 2));

      const source = JSON.stringify(routeFiles(chunks));
      this.emitFile({ type: "asset", fileName: "preloads.json", source });
    },
  };
}
