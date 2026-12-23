// The server build: `bun build` with Reylo's plugin, so a cmd that imports a .sql file gets the
// query and its migrations in the binary. The `bun build` CLI takes no plugins, so this is the
// same build through `Bun.build`. Usage: `bun scripts/build-server.ts [out folder]`.
import type { BunPlugin } from "bun";
import reylo from "reylo/esbuild";

const out = process.argv[2] ?? "dist";
const sql = reylo();

/**
 * Reylo's esbuild plugin, on Bun's plugin types: Reylo types `onLoad` wider than Bun takes
 * (reylosql/reylo#1099). Delete this once Reylo ships Bun's types.
 */
const reyloBun: BunPlugin = {
  name: sql.name,
  setup(build) {
    sql.setup({
      initialOptions: { absWorkingDir: process.cwd() },
      onStart: (callback) => void build.onStart(callback),
      onEnd: (callback) => void build.onEnd(() => callback()),
      onLoad: (options, callback) =>
        void build.onLoad(options, async (args) => {
          const result = await callback(args);
          if (result === undefined) return undefined;
          if (result.contents === undefined) {
            return { errors: result.errors, warnings: result.warnings };
          }

          return { contents: result.contents, loader: "js", warnings: result.warnings };
        }),
    });
  },
};

const result = await Bun.build({
  entrypoints: ["cmds/host.ts", "cmds/telemetry-worker.ts"],
  // The binary runs in any folder: a bunfig.toml there (this repo's own, too) is not its config.
  compile: { outfile: `${out}/server`, autoloadBunfig: false },
  bytecode: true,
  format: "esm",
  minify: true,
  sourcemap: "linked",
  define: { "process.env.NODE_ENV": '"production"' },
  metafile: true,
  plugins: [reyloBun],
});

if (!result.success) throw new AggregateError(result.logs, "server build failed");
await Bun.write(`${out}/meta.json`, JSON.stringify(result.metafile));
