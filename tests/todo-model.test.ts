import { exits } from "@tinkered/cli/test";
import { createScope } from "@tinkered/core";
import type { Scope } from "@tinkered/core";
import { makeTestRandom } from "@tinkered/core/testing";
import * as fc from "fast-check";
import { expect, test } from "vite-plus/test";

import { todo } from "@/todo";
import type { Todo } from "@/todo/contract";
import { todoOps } from "@/todo/ops.server";

// The smallest model-based test: the model is an array. Copy this file for a new feature. For one
// with people, rules and pages, see `./issues-model.test.ts`.

type Model = { list: Todo[] };
type Command = fc.Command<Model, Scope.Handle>;

/** The todo at this place, or one that was never there. */
const pick = (model: Model, at: number) => model.list[at]?.id ?? "none";

/** Each op does the same thing to the array and to the board, then the two must be equal. */
const same = (model: Model, server: Scope.Handle) =>
  expect(server.resolve(todo.board.todos).get()).toEqual(model.list);

const add = (title: string): Command => ({
  check: () => true,
  run: (model, server) => {
    const { id } = server.run(todoOps["todo.add"], { input: { title } });
    model.list.push({ id, title, done: false });
    same(model, server);
  },
  toString: () => `add ${title}`,
});

const toggle = (at: number): Command => ({
  check: () => true,
  run: (model, server) => {
    const id = pick(model, at);
    const out = server.run(todoOps["todo.toggle"], { input: { id } });
    const item = model.list[at];

    if (item) item.done = !item.done;
    expect(out).toEqual(item ? { kind: "toggled", done: item.done } : { kind: "gone", id });
    same(model, server);
  },
  toString: () => `toggle ${at}`,
});

const remove = (at: number): Command => ({
  check: () => true,
  run: (model, server) => {
    const id = pick(model, at);
    const out = server.run(todoOps["todo.remove"], { input: { id } });
    const cut = model.list.splice(at, 1);
    expect(out).toEqual(cut.length ? { kind: "removed" } : { kind: "gone", id });
    same(model, server);
  },
  toString: () => `remove ${at}`,
});

const at = fc.nat({ max: 5 });

/** An op with no line here is a type error: a new op joins the search. */
const commands = {
  "todo.add": fc.string({ minLength: 1, maxLength: 5 }).map(add),
  "todo.toggle": at.map(toggle),
  "todo.remove": at.map(remove),
} satisfies Record<keyof typeof todoOps, fc.Arbitrary<Command>>;

test("any run of adds, toggles and removes: the board holds what an array would", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.commands(Object.values(commands), { maxCommands: 30, size: "max" }),
      async (cmds) => {
        const server = await createScope({
          random: makeTestRandom({ seed: 1 }),
          capsules: [
            exits({ file: process.env.TINKER_EXITS }),
            todo.board({ serve: true }),
            todo.api({ implement: todoOps }),
          ],
        }).ready;
        try {
          fc.modelRun(() => ({ model: { list: [] }, real: server }), cmds);
        } finally {
          await server.close();
        }
      },
    ),
  );
});
