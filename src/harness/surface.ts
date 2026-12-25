import {
  applySpecPatch,
  createMixedStreamParser,
  defineCatalog,
  type Spec,
  validateSpec,
} from "@json-render/core";
import { schema } from "@json-render/react/schema";
import { operation } from "@tinkered/core";
import { z as full } from "zod";
import { z } from "zod/mini";

import { type Act, actShape } from "./contract";

// The surface language: json-render's spec on a catalog of ours. One spec, two carriers: a
// ```spec fence in a reply shows it; the input of a `ui_ask` call asks with it.

/** What a model may draw, and what a person may do on it. */
export const catalog = defineCatalog(schema, {
  components: {
    Card: {
      props: full.object({ title: full.string() }),
      slots: ["default"],
      description: "A titled box. Its children go one below the other.",
    },
    Text: { props: full.object({ text: full.string() }), description: "One paragraph." },
    Table: {
      props: full.object({
        columns: full.array(full.string()),
        rows: full.array(full.array(full.string())),
      }),
      description: "A small table of facts.",
    },
    Button: {
      props: full.object({ label: full.string() }),
      events: ["press"],
      description: "Runs its `press` action: choose, approve or decline.",
    },
  },
  actions: {
    choose: { params: full.object({ value: full.string() }), description: "Picks one value." },
    approve: { params: full.object({}), description: "Says yes." },
    decline: { params: full.object({}), description: "Says no." },
  },
});

export type Segment =
  | { readonly kind: "md"; readonly text: string }
  /** `n`: the block's place in its reply. With the step's id it is the block's address. */
  | { readonly kind: "spec"; readonly n: number; readonly spec: Spec };

/** A reply's text, as prose and surfaces. It reads a half reply too: the last block still grows. */
export const segments = operation({
  label: "surface.segments",
  input: z.object({ text: z.string() }),
  run: (_, { input }) => {
    const found: Segment[] = [];
    let blocks = 0;
    const parser = createMixedStreamParser({
      onText: (text) => {
        const last = found.at(-1);
        if (last?.kind === "md") found.splice(-1, 1, { kind: "md", text: last.text + text });
        // The empty line around a fence does not end the block.
        else if (text.trim()) found.push({ kind: "md", text });
      },
      onPatch: (patch) => {
        const last = found.at(-1);
        const fresh = last?.kind !== "spec" || patch.path === "/root";
        const block = fresh
          ? { kind: "spec" as const, n: blocks++, spec: { root: "", elements: {} } }
          : last;

        if (fresh) found.push(block);
        found.splice(-1, 1, { ...block, spec: applySpecPatch(block.spec, patch) });
      },
    });

    parser.push(input.text);
    parser.flush();
    return found;
  },
});

/** Checks a surface before a person sees it. The findings go back to the model. */
export const checkSpec = operation({
  label: "surface.check",
  input: z.object({ spec: z.unknown() }),
  run: (_, { input }) => {
    const read = catalog.validate(input.spec);
    if (!read.success || !read.data) {
      return { kind: "bad" as const, findings: [String(read.error?.message)] };
    }

    const { valid, issues } = validateSpec(read.data);
    return valid
      ? { kind: "ok" as const }
      : { kind: "bad" as const, findings: issues.map((issue) => issue.message) };
  },
});

/** An action's text form, for when no call waits for it. */
export const actText = operation({
  label: "surface.actText",
  input: actShape,
  run: (_, { input: act }: { input: Act }) => {
    switch (act.action) {
      case "choose":
        return `I chose: ${act.params.value}`;
      case "approve":
        return act.params.note ? `Approved: ${act.params.note}` : "Approved.";
      case "decline":
        return act.params.note ? `Declined: ${act.params.note}` : "Declined.";
    }
  },
});
