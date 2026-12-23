import { data, remoteData, rpc } from "@tinkered/core";
import { z } from "zod/mini";

// The todo feature's contract: both sides import it. What can be read (`todoBoard`, remote data)
// and what can be asked (`todoApi`, rpc). Both are capsules: each cmd installs them with its side's
// config, the server with `serve` and `implement`, the tab with `read` and `remote`.

export const todoShape = z.object({ id: z.string(), title: z.string(), done: z.boolean() });
export type Todo = z.infer<typeof todoShape>;

/** A todo that is no longer there: a domain outcome, so it is part of the output shape. */
const gone = z.object({ kind: z.literal("gone"), id: z.string() });

/**
 * The list, as the server holds it: a keyed cell, one member per todo (ADR 0135). Only the ops in
 * `./ops.server` write it. A write changes one member, so a tab asks for that member alone.
 */
export const todos = data({
  label: "todo.list",
  mode: "keyed",
  parse: todoShape,
  key: (t) => ({ id: t.id }),
});

/**
 * Read: the server serves the list by part. A tab reads `todoBoard.todos.where({})` for every
 * todo, or `todoBoard.todos.of({ id })` for one; a set on the server tells each reader of it.
 */
export const todoBoard = remoteData({ todos });

/** Ask: every change is a call, and the server is the only writer. Outcomes are output. */
export const todoApi = rpc({
  "todo.add": {
    input: z.object({ title: z.string().check(z.trim(), z.minLength(1)) }),
    output: z.object({ id: z.string() }),
  },
  "todo.toggle": {
    input: z.object({ id: z.string() }),
    output: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("toggled"), done: z.boolean() }),
      gone,
    ]),
  },
  "todo.remove": {
    input: z.object({ id: z.string() }),
    output: z.discriminatedUnion("kind", [z.object({ kind: z.literal("removed") }), gone]),
  },
});
