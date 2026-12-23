import { exits } from "@tinkered/cli/test";
import { createScope } from "@tinkered/core";
import type { Scope } from "@tinkered/core";
import { makeTestClock, makeTestRandom, memory } from "@tinkered/core/testing";

import { issues } from "@/issues";
import { demoSignIn, issueOps, membersOnly } from "@/issues/ops.server";
import { signIn, whoMeta } from "@/issues/sign-in";

import type { Call, Teams } from "./issues";

// The issue board as the cmds install it, over `memory`: one server and a signed-in tab per person.
// The model test drives it: `ask` makes a model's call for real, `held` reads back what is stored.

const services = [issues.board, issues.api];
const file = process.env.TINKER_EXITS;

/** Time and chance of a scope: the same calls give the same run, so a failure repeats. */
const still = () => ({ clock: makeTestClock(), random: makeTestRandom({ seed: 1 }) });

export const openBoard = async () => {
  const server = await createScope({
    ...still(),
    capsules: [
      exits({ file }),
      issues.board({ serve: true, onStart: [demoSignIn, membersOnly] }),
      issues.api({ implement: issueOps, onStart: [demoSignIn] }),
      memory.server({ services }),
    ],
  }).ready;
  const tabs = new Map<string, Scope.Handle>();

  /** This person's tab. */
  const tab = async (me: string) => {
    const open = tabs.get(me);
    if (open) return open;

    const scope = await createScope({
      ...still(),
      capsules: [
        exits({ file }),
        memory.client({ peer: server, meta: whoMeta }),
        issues.board({ read: memory.client }),
        issues.api({ remote: memory.client }),
      ],
    }).ready;
    scope.run(signIn, { input: { name: me } });
    tabs.set(me, scope);
    return scope;
  };

  const rows = (teamId: string) => server.resolve(issues.board.issues.where({ teamId })).get();

  /** The id behind an issue's number, or one the server never gave. */
  const id = (call: { teamId: string; number: number }) =>
    rows(call.teamId).find((i) => i.number === call.number)?.id ?? "none";

  /** Makes this call from this person's tab. */
  const ask = async (me: string, call: Call) => {
    const scope = await tab(me);
    const { teamId } = call;
    switch (call.op) {
      case "team.create":
        return scope.run(issues.api["team.create"], { input: { teamId } });
      case "team.add":
        return scope.run(issues.api["team.add"], { input: { teamId, userId: call.userId } });
      case "issue.create":
        return scope.run(issues.api["issue.create"], { input: { teamId, title: call.title } });
      case "issue.move": {
        const { version, state } = call;
        return scope.run(issues.api["issue.move"], {
          input: { teamId, id: id(call), version, state },
        });
      }
      case "comment.add":
        return scope.run(issues.api["comment.add"], {
          input: { teamId, issueId: id(call), text: call.text },
        });
    }
  };

  /** Every team as the server holds it, in the model's shape. */
  const held = (): Teams => {
    const teams: Record<string, Teams[string]> = {};
    for (const { teamId } of server.resolve(issues.board.members).get()) {
      if (teams[teamId]) continue;
      const list = rows(teamId);
      teams[teamId] = {
        members: server
          .resolve(issues.board.members.where({ teamId }))
          .get()
          .map((m) => m.userId),
        issues: list.map(({ number, title, state, version }) => ({
          number,
          title,
          state,
          version,
        })),
        comments: server
          .resolve(issues.board.comments)
          .get()
          .filter((c) => c.teamId === teamId)
          .map(({ issueId, author, text }) => ({
            on: list.find((i) => i.id === issueId)?.number ?? 0,
            author,
            text,
          })),
      };
    }
    return teams;
  };

  const close = async () => {
    for (const scope of tabs.values()) await scope.close();
    await server.close();
  };

  return { server, tab, ask, held, close };
};
