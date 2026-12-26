import { run } from "@tinkered/bun";

import main from "./consumer";

/** Runs one consumer as a process: `run` owns signals and the exit code. */
await run(main);
