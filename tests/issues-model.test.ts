import * as fc from "fast-check";
import { expect, test } from "vite-plus/test";

import { issues } from "@/issues";
import { states } from "@/issues/contract";
import type { issueOps } from "@/issues/ops.server";

import { answer } from "./models/issues";
import type { Call, Team, Teams } from "./models/issues";
import { openBoard } from "./models/issues.board";

// Model-based test (fast-check `commands`): long random runs of calls from three tabs. After each
// call the real answer and the real cells must equal the model's (`./models/issues`). A run that
// fails is cut down to its shortest form and printed with its seed.
//
// Random calls alone almost never get past "gone". So most calls here can work: they name the
// team that exists, an issue it has, and the version it is at. `far` makes some of them miss.

const people = ["ana", "bo", "cy"];
const who = fc.constantFrom(...people);

const teamId = fc.oneof(
  { weight: 5, arbitrary: fc.constant("ENG") },
  { weight: 1, arbitrary: fc.constant("OPS") },
);

const nth = fc.nat({ max: 9 });

/** How far a move's version is from the real one: mostly not at all. */
const far = fc.oneof(
  { weight: 4, arbitrary: fc.constant(0) },
  { weight: 1, arbitrary: fc.constantFrom(-1, 1) },
);

/** Text as the contract lets it through: trimmed, and not empty. */
const text = fc
  .string({ minLength: 1, maxLength: 8 })
  .map((s) => s.trim())
  .filter((s) => s !== "");

/** A call, made when its turn comes: it can then name what the teams hold by that time. */
type Plan = (teams: Teams) => Call;

const issueAt = (teams: Teams, id: string, at: number) => {
  const list = teams[id]?.issues ?? [];
  return list[at % (list.length + 1)] ?? { number: list.length + 1, version: 1 };
};

/** One plan of each op. An op with no line here is a type error: a new op joins the search. */
const plans = {
  "team.create": teamId.map((id) => () => ({ op: "team.create", teamId: id })),
  "team.add": fc.tuple(teamId, who).map(([id, userId]) => () => ({
    op: "team.add",
    teamId: id,
    userId,
  })),
  "issue.create": fc.tuple(teamId, text).map(([id, title]) => () => ({
    op: "issue.create",
    teamId: id,
    title,
  })),
  "issue.move": fc
    .tuple(teamId, nth, far, fc.constantFrom(...states))
    .map(([id, at, off, state]) => (teams) => {
      const { number, version } = issueAt(teams, id, at);
      return { op: "issue.move", teamId: id, number, version: version + off, state };
    }),
  "comment.add": fc.tuple(teamId, nth, text).map(([id, at, said]) => (teams) => {
    const { number } = issueAt(teams, id, at);
    return { op: "comment.add", teamId: id, number, text: said };
  }),
} satisfies Record<keyof typeof issueOps, fc.Arbitrary<Plan>>;

type Real = Awaited<ReturnType<typeof openBoard>>;
type Model = { teams: Teams };

const command = (me: string, plan: Plan): fc.AsyncCommand<Model, Real> => {
  let shown = "";
  return {
    check: () => true,
    run: async (model, real) => {
      const call = plan(model.teams);
      shown = `${me}: ${JSON.stringify(call)}`;
      const [out, teams] = answer(model.teams, me, call);
      model.teams = teams;

      expect(await real.ask(me, call)).toEqual(out);
      expect(real.held()).toEqual(teams);
    },
    toString: () => shown,
  };
};

/** A new member is rare: with everyone in the team, no call comes from outside it. */
const plan = fc.oneof(
  ...Object.values(plans).map((arbitrary) => ({
    weight: arbitrary === plans["team.add"] ? 1 : 5,
    arbitrary,
  })),
);

const commands = fc.tuple(who, plan).map(([me, plan]) => command(me, plan));

const until = async (ok: () => boolean) => {
  const end = Date.now() + 3000;
  while (!ok()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 1));
  }
};

/** At rest, a member's tab shows the team as it is; a person outside it is refused. */
const showsIt = async (real: Real, me: string, id: string, team: Team) => {
  const tab = await real.tab(me);
  const part = issues.board.issues.where({ teamId: id });
  const list = tab.resolve(part);
  const status = tab.resolve(issues.board.status(part));
  const stop = list.watch(() => undefined);
  const inside = team.members.includes(me);

  await until(() => status.get()?.status === (inside ? "ready" : "fault"));
  const titles = list.get().map((i) => i.title);
  expect(titles).toEqual(inside ? team.issues.map((i) => i.title) : []);
  stop();
};

// About 5,000 calls: 2 s alone, more when `tinker check` records each one.
test("any run of calls: each answer and each cell is the model's, and every tab shows it", async () => {
  await fc.assert(
    fc.asyncProperty(fc.commands([commands], { maxCommands: 60, size: "max" }), async (cmds) => {
      const real = await openBoard();
      const model: Model = { teams: {} };
      try {
        await fc.asyncModelRun(() => ({ model, real }), cmds);
        for (const [id, team] of Object.entries(model.teams)) {
          for (const me of people) await showsIt(real, me, id, team);
        }
      } finally {
        await real.close();
      }
    }),
  );
}, 30_000);

// A property test: one rule, many inputs.

test("one team per key, however a person writes it: spaces and small letters are the same key", async () => {
  await fc.assert(
    fc.asyncProperty(fc.stringMatching(/^[a-zA-Z][a-zA-Z0-9]{1,9}$/), async (key) => {
      const real = await openBoard();
      const teamId = key.toUpperCase();
      try {
        const first = await real.ask("ana", { op: "team.create", teamId: ` ${key}` });
        const again = await real.ask("bo", { op: "team.create", teamId: `${key.toLowerCase()} ` });
        expect([first, again]).toEqual([
          { kind: "created", teamId },
          { kind: "exists", teamId },
        ]);
      } finally {
        await real.close();
      }
    }),
  );
});
