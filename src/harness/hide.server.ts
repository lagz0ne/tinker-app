import { dlopen, FFIType } from "bun:ffi";

import { capsule, operation, tag } from "@tinkered/core";

// A consumer has a token, and it runs an agent that can read files as the same user. On Linux a
// process's first environment is such a file: `/proc/<id>/environ`. So the consumer gives up its
// "dumpable" mark, as ssh-agent does, and then only root can read it, or the process's memory.

/** `process.platform` of the cmd. */
const platform = tag<string>({ label: "hide.platform" });

/** Linux's number for it (`prctl(2)`). */
const PR_SET_DUMPABLE = 4;

const hideSelf = operation({
  label: "hide.self",
  depends: { platform },
  run: ({ platform }) => {
    // Elsewhere there is no `/proc`, and no container runs.
    if (platform !== "linux") return { kind: "elsewhere" as const };

    const { i32, u64 } = FFIType;
    const libc = dlopen("libc.so.6", {
      prctl: { args: [i32, u64, u64, u64, u64], returns: i32 },
    });
    const failed = libc.symbols.prctl(PR_SET_DUMPABLE, 0n, 0n, 0n, 0n);
    libc.close();
    if (failed) throw new Error("This process cannot hide its token from the agent it runs.");
    return { kind: "hidden" as const };
  },
});

export const hide = capsule({
  label: "hide",
  config: { platform: platform.required },
  exports: { hideSelf },
  hooks: {
    async start({ next, run }) {
      await run(hideSelf, {}, { role: "setup", explain: "Hides the token from the agent" });
      await next();
    },
  },
});
