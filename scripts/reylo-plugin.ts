import type { BunPlugin } from "bun";
import reylo from "reylo/esbuild";

const sql = reylo();

/**
 * Reylo's esbuild plugin, on Bun's plugin types, for `build.plugins` in tinker.json: a cmd that
 * imports a .sql file gets the query and its migrations in the binary. Reylo types `onLoad` wider
 * than Bun takes (reylosql/reylo#1099). Delete this once Reylo ships Bun's types.
 */
const plugin: BunPlugin = {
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

export default plugin;
