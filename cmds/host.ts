import { run } from "@tinkered/bun";

import main from "./server";

/**
 * `tinker build` makes one binary from this file, as bytecode, with the page inside. `run` owns
 * signals and the exit code; `serve` in the root listens. `tinker dev` runs it with `--hot`.
 */
await run(main);
