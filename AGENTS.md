# Working on this app

This app runs on Tinker: `@tinkered/core`,
`@tinkered/react`, `@tinkered/bun`.
The rules for Tinker code ship inside those
packages as skills. A skill has the version of
the code you have installed.

<!-- intent-skills:start -->

## Skill Loading

Use the repository’s installed Intent. If it is unavailable, report the missing dependency instead of downloading a replacement.
Before editing files for a substantial task:

- Run `bunx --no-install --package @tanstack/intent intent list` from the workspace root to see available local skills.
- If a listed skill matches the task, run `bunx --no-install --package @tanstack/intent intent load <package>#<skill>` before changing files.
- Use the loaded `SKILL.md` guidance while making the change.
- Monorepos: when working across packages, run the skill check from the workspace root and prefer the local skill for the package being changed.
- Multiple matches: prefer the most specific local skill for the package or concern you are changing; load additional skills only when the task spans multiple packages or concerns.

<!-- intent-skills:end -->

## After you edit: run the check

1. `bun run check:plain` runs `tinker check`.
   It runs six stages: types, rules, graph,
   tests, exits, then effects. The graph is
   `tinker.graph`: one line per operation, with
   what it reads, writes and calls.
   An exit is one way out of an
   operation: each `kind` of its answer, a
   refusal, or a plain return. A test must reach
   each one, and read the answer it gets:
   `await op()` alone, or `toBeDefined()`, is a
   finding.
   The effects are `tinker.effects`: one line
   per operation and exit, with the cells the
   tests saw it write.
   After you change an operation or a test, run
   `bunx --no-install tinker check --write`, read
   the diff of both files, and commit them. A
   changed line you did not mean is a bug: fix
   the code.
   Do not delete an assert and write the file
   again to make a finding go away.
   A finding is one line, then its fix:
   `<file>:<line> <rule id> <what is there>`.
   The last line says what to do next.
   Fix each finding, then run it again.
   Only `tinker check: OK` says the code is done.
2. `bun run check:style`: format and lint.
3. `bun run check`: types, tests, orders, build.

A new op of a feature joins its model test
(`tests/*-model.test.ts`), and its model when it
has one (`tests/models/`). A new feature starts
from a copy of `tests/todo-model.test.ts`.
A new route is a file in `src/routes`. Do not
export its page: `check:routes` fails then.

Do not start `bun run dev` to check a change.
`bun run check:plain` runs the tests; there is
no server to start or stop.

No cast: no `as` but `as const`, no `!`, no `any`.
A `switch` on a call's `kind` has a case for
each kind, and no `default`.

A test scope lists `exits` first, so the check
sees what the test reached:
`exits({ file: process.env.TINKER_EXITS })` in a
server test, `exits({ store: localStorage })` in
a browser test.

An exception to a rule goes in `tinker.json`,
with its reason.
Do not add one to make a check pass.
