import { operation, tag } from "@tinkered/core";
import { z } from "zod/mini";

import { type Call, type Hold, holds, judge } from "./hold.server";
import { afterShape, type Piece, pieceShape } from "./work";

// An outside agent keeps a session of its own, on the disk of the machine it runs on. A consumer
// copies it to the server while the agent works, so a consumer on another machine can go on.

export const saveSlot = tag<Call<"work.save">>({ label: "worker.save" });
export const loadSlot = tag<Call<"work.load">>({ label: "worker.load" });

/** Keeps one piece on the server. It tries until the server has it, or the thread is lost. */
export const saveSession = operation({
  label: "worker.saveSession",
  input: z.object({ thread: z.string(), session: z.string(), piece: pieceShape }),
  depends: { holds, save: saveSlot.required, judge },
  run: async ({ holds, save, judge }, { input: { thread, session, piece } }) => {
    const hold = holds.get(thread);
    if (!hold) throw new Error(`This consumer does not hold ${thread}.`);

    for (let verdict = "retry"; verdict !== "ok";) {
      hold.lost.signal.throwIfAborted();
      const got = await save.settle({ input: { lease: hold.lease, session, ...piece } });
      verdict = await judge.run({ input: { hold, got } });
    }
  },
});

/** The pieces after `after`. It asks until the server answers, or the thread is lost. */
const nextPieces = operation({
  label: "worker.nextPieces",
  input: z.object({ hold: z.custom<Hold>(), session: z.string(), after: afterShape }),
  depends: { load: loadSlot.required, judge },
  run: async ({ load, judge }, { input: { hold, session, after } }): Promise<readonly Piece[]> => {
    for (;;) {
      hold.lost.signal.throwIfAborted();
      const got = await load.settle({ input: { lease: hold.lease, session, after } });
      await judge.run({ input: { hold, got } });
      if (got.status === "success" && got.value.kind === "pieces") return got.value.pieces;
    }
  },
});

/** The whole session that the server has: the text of each part. */
export const loadSession = operation({
  label: "worker.loadSession",
  input: z.object({ thread: z.string(), session: z.string() }),
  depends: { holds, nextPieces },
  run: async ({ holds, nextPieces }, { input: { thread, session } }) => {
    const hold = holds.get(thread);
    if (!hold) throw new Error(`This consumer does not hold ${thread}.`);

    const parts = new Map<string, string>();
    let after = { part: "", at: -1 };
    for (;;) {
      const pieces = await nextPieces.run({ input: { hold, session, after } });
      for (const { part, text } of pieces) parts.set(part, (parts.get(part) ?? "") + text);

      const last = pieces.at(-1);
      if (!last) return parts;
      after = { part: last.part, at: last.at };
    }
  },
});
