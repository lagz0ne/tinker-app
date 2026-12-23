import type { Issue } from "@/issues/contract";

// What the issue board must do, as plain data with no Tinker in it. Two checks read this file:
// - `issues.tla.ts` (tla-ts): do the board's rules hold in this model, after every order of calls?
// - `../issues-model.test.ts` (fast-check): does the real board answer as this model does?
// So a rule proved on the model holds for the board. When you add an op to the board, add its
// case to `answer`, a call to the test and a step to the tla file.

type Row = Pick<Issue, "number" | "title" | "state" | "version">;

/** A team as the model holds it: who is in it, and its issues in the order they were made. */
export type Team = {
  readonly members: ReadonlyArray<string>;
  readonly issues: ReadonlyArray<Row>;
  readonly comments: ReadonlyArray<{ on: number; author: string; text: string }>;
};

/** Every team, by its key. A team that nobody made is not there. */
export type Teams = Readonly<Record<string, Team>>;

/** One call. An issue is named by its number: its id is chance, so the model never sees one. */
export type Call =
  | { op: "team.create"; teamId: string }
  | { op: "team.add"; teamId: string; userId: string }
  | { op: "issue.create"; teamId: string; title: string }
  | { op: "issue.move"; teamId: string; number: number; version: number; state: Row["state"] }
  | { op: "comment.add"; teamId: string; number: number; text: string };

type Out = Readonly<Record<string, unknown>>;
type InTeam = Exclude<Call, { op: "team.create" }>;

const gone: Out = { kind: "gone" };

/** A member's call: the answer, and the team after it. */
const inside = (team: Team, me: string, call: InTeam): [Out, Team] => {
  switch (call.op) {
    case "team.add": {
      const members = [...new Set([...team.members, call.userId])];
      return [{ kind: "added" }, { ...team, members }];
    }
    case "issue.create": {
      const number = team.issues.length + 1;
      const row: Row = { number, title: call.title, state: "backlog", version: 1 };
      return [
        { kind: "created", number },
        { ...team, issues: [...team.issues, row] },
      ];
    }
    case "issue.move":
      return move(team, call);
    case "comment.add": {
      if (!team.issues.some((i) => i.number === call.number)) return [gone, team];

      const said = { on: call.number, author: me, text: call.text };
      return [{ kind: "added" }, { ...team, comments: [...team.comments, said] }];
    }
  }
};

/** A move counts only from the version the server holds: no move undoes one its caller missed. */
const move = (team: Team, call: Extract<Call, { op: "issue.move" }>): [Out, Team] => {
  const row = team.issues.find((i) => i.number === call.number);
  if (!row) return [gone, team];
  if (row.version !== call.version) return [{ kind: "stale", version: row.version }, team];

  const version = row.version + 1;
  const issues = team.issues.map((i) => (i === row ? { ...row, state: call.state, version } : i));
  return [
    { kind: "moved", version },
    { ...team, issues },
  ];
};

/** What the board must answer to this person's call, and the teams after it. */
export const answer = (teams: Teams, me: string, call: Call): [Out, Teams] => {
  const { teamId } = call;
  const team = teams[teamId];
  if (call.op === "team.create") {
    if (team) return [{ kind: "exists", teamId }, teams];

    const made = { members: [me], issues: [], comments: [] };
    return [
      { kind: "created", teamId },
      { ...teams, [teamId]: made },
    ];
  }
  // Nobody outside a team learns of it or changes it, whatever they call.
  if (!team?.members.includes(me)) return [gone, teams];

  const [out, next] = inside(team, me, call);
  return [out, next === team ? teams : { ...teams, [teamId]: next }];
};
