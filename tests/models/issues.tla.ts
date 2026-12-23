import { answer } from "./issues";
import type { Call, Teams } from "./issues";

// Every order of calls on the issue board, checked by tla-ts: `bun run check:orders`.
// Each `let` is state. Each exported function with inputs is a step, and tla-ts tries it with
// every input, in every order. Each exported function with no input is a rule: it must be true
// after every step. A broken rule prints the shortest way to it.
//
// The bounds: two people, one team, two issues, two moves of the first, one comment.

/** @symmetric No rule names one person, so tla-ts tries one of each group that is alike. */
type Person = "ana" | "bo";

const teamId = "ENG";

let teams: Teams = {};
/** Issue 1 as each person's page shows it. A page may be old: only `look` renews it. */
let page: Partial<Record<Person, { version: number; state: string }>> = {};
/** Who made the team, then who a member added. */
let invited: ReadonlyArray<Person> = [];
/** A move replaced a state that the mover's page did not show. */
let lostMove = false;
/** A person outside the team got an answer that says more than `gone` or `exists`. */
let leak = false;

const ask = (me: Person, call: Call) => {
  const [{ kind }, next] = answer(teams, me, call);
  const told = call.op !== "team.create" && kind !== "gone";
  const changed = kind !== "created" && next !== teams;
  if (!invited.includes(me) && (told || changed)) leak = true;

  teams = next;
  return kind;
};

const issues = () => teams[teamId]?.issues ?? [];

export const createTeam = (me: Person) => {
  if (ask(me, { op: "team.create", teamId }) === "created") invited = [me];
};

export const addMember = (me: Person, userId: Person) => {
  const kind = ask(me, { op: "team.add", teamId, userId });
  if (kind === "added" && !invited.includes(userId)) invited = [...invited, userId];
};

export const createIssue = (me: Person) => {
  if (issues().length < 2) ask(me, { op: "issue.create", teamId, title: "x" });
};

/** A member's page shows issue 1 as it is now. */
export const look = (me: Person) => {
  const [first] = issues();
  if (!first || !invited.includes(me)) return;
  page = { ...page, [me]: { version: first.version, state: first.state } };
};

export const move = (me: Person, state: "doing" | "done") => {
  const [before] = issues();
  if (before && before.version > 2) return;

  const shown = page[me] ?? { version: 0, state: "" };
  const { version } = shown;
  const kind = ask(me, { op: "issue.move", teamId, number: 1, version, state });
  if (kind === "moved" && before?.state !== shown.state) lostMove = true;
};

export const comment = (me: Person, number: 1 | 2) => {
  if (teams[teamId]?.comments.length) return;
  ask(me, { op: "comment.add", teamId, number, text: "hi" });
};

export const noMoveIsLost = () => !lostMove;

export const nobodyOutsideLearnsOrChangesAnything = () => !leak;

export const theTeamIsWhoWasInvited = () =>
  (teams[teamId]?.members ?? []).toString() === invited.toString();

export const issueNumbersHaveNoGapAndNoTwin = () =>
  issues().every((row, i) => row.number === i + 1);

export const everyCommentIsAMembersOnARealIssue = () =>
  (teams[teamId]?.comments ?? []).every(
    (said) =>
      invited.some((id) => id === said.author) && issues().some((i) => i.number === said.on),
  );
