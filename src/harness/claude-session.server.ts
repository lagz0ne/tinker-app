import type { SessionStore, SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";
import { operation } from "@tinkered/core";
import { z } from "zod/mini";

import { type Piece, pieceSize } from "./work";
import { worker } from "./worker.server";

// Claude Code's own session, on our server. The Agent SDK gives each line that the program writes
// to a `SessionStore`, and puts the lines back on disk before a program that resumes.

/** A line of the session. Only the ids are ours to read; the rest goes through as it is. */
const entryShape = z.looseObject({
  type: z.string(),
  uuid: z.optional(z.string()),
  timestamp: z.optional(z.string()),
});

/** The words that came in the middle of a turn: the line has an id of its own, and theirs here. */
const steerShape = z.looseObject({ attachment: z.looseObject({ source_uuid: z.string() }) });

/** The space of our ids (UUID v5). */
const space = "5f0c3a52-7f0e-4c3a-9b5e-6d1b0f3c7a11";

/** The SDK's type of an id. */
const uuid = z.templateLiteral([
  z.string(),
  "-",
  z.string(),
  "-",
  z.string(),
  "-",
  z.string(),
  "-",
  z.string(),
]);

/** The id of a submission in Claude Code's session: the same each time it is sent. */
export const messageId = operation({
  label: "claude.messageId",
  input: z.object({ thread: z.string(), seq: z.number() }),
  run: (_, { input: { thread, seq } }) => uuid.parse(Bun.randomUUIDv5(`${thread}/${seq}`, space)),
});

/** Cuts lines into pieces. A piece starts where a line starts, unless that line is a large one.
 * So a cut line never shares a piece with a whole one. */
const cut = operation({
  label: "claude.cut",
  input: z.object({ entries: z.custom<readonly SessionStoreEntry[]>() }),
  run: (_, { input: { entries } }): readonly string[] => {
    const pieces: string[] = [];
    let open = "";
    for (const entry of entries) {
      const line = `${JSON.stringify(entry)}\n`;
      if (open && open.length + line.length > pieceSize) {
        pieces.push(open);
        open = "";
      }
      open += line;
      if (open.length <= pieceSize) continue;

      const count = Math.ceil(open.length / pieceSize);
      for (let n = 0; n < count; n += 1) {
        pieces.push(open.slice(n * pieceSize, (n + 1) * pieceSize));
      }
      open = "";
    }
    return open ? [...pieces, open] : pieces;
  },
});

/** The session that the server has. A line that a crash cut has no end, so it goes. */
const read = operation({
  label: "claude.readSession",
  input: z.object({ thread: z.string(), session: z.optional(z.string()) }),
  depends: { load: worker.loadSession },
  run: async ({ load }, { input: { thread, session } }) => {
    const parts = session
      ? await load.run({ input: { thread, session } })
      : new Map<string, string>();
    return new Map(
      [...parts].map(([part, text]) => {
        const whole = text.slice(0, text.lastIndexOf("\n") + 1);
        const entries = whole
          .split("\n")
          .filter(Boolean)
          .map((line) => entryShape.parse(JSON.parse(line)));
        return [part, { size: whole.length, entries }] as const;
      }),
    );
  },
});

/** Opens the store of one run of the program. */
export const openStore = operation({
  label: "claude.openStore",
  input: z.object({ thread: z.string(), session: z.optional(z.string()) }),
  depends: { read, cut, save: worker.saveSession },
  run: async ({ read, cut, save }, { input }) => {
    const { thread } = input;
    const had = await read.run({ input });
    const sizes = new Map([...had].map(([part, { size }]) => [`${input.session}/${part}`, size]));
    let last: Promise<void> = Promise.resolve();

    const put = async (session: string, part: string, entries: readonly SessionStoreEntry[]) => {
      const name = `${session}/${part}`;
      for (const text of cut.run({ input: { entries } })) {
        const piece: Piece = { part, at: sizes.get(name) ?? 0, text };
        await save.run({ input: { thread, session, piece } });
        sizes.set(name, piece.at + text.length);
      }
    };
    const store: SessionStore = {
      append: ({ sessionId, subpath = "" }, entries) => {
        // One after the other: a piece starts where the one before it ended.
        last = last.catch(() => undefined).then(() => put(sessionId, subpath, entries));
        return last;
      },
      load: async ({ subpath = "" }) => had.get(subpath)?.entries ?? null,
      listSubkeys: async () => [...had.keys()].filter(Boolean),
    };

    const main = had.get("")?.entries ?? [];
    const ids = main.flatMap((entry) => {
      const steer = steerShape.safeParse(entry).data;
      return [entry.uuid, steer?.attachment.source_uuid];
    });
    return { store, found: main.length > 0, ids: new Set<string | undefined>(ids) };
  },
});
