import { defineRegistry, JSONUIProvider, Renderer } from "@json-render/react";
import { resource, tag } from "@tinkered/core";
import { useData, useRun } from "@tinkered/react";
import { memo } from "react";
import Markdown from "react-markdown";
import { z } from "zod/mini";

import { harnessPage } from "./client";
import { actShape, askName, harnessApi } from "./contract";
import { catalog, segments } from "./surface";
import type { Asked, Step, View } from "./view";

// The page of a thread. It draws the view and asks the server; it holds no state of its own.

const { registry } = defineRegistry(catalog, {
  components: {
    Card: ({ props, children }) => (
      <section className="hs-card">
        <h3>{props.title}</h3>
        {children}
      </section>
    ),
    Text: ({ props }) => <p>{props.text}</p>,
    Table: ({ props }) => (
      <table>
        <thead>
          <tr>
            {props.columns.map((name) => (
              <th key={name}>{name}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {props.rows.map((row) => (
            <tr key={row.join("|")}>
              {row.map((cell, at) => (
                <td key={props.columns[at]}>{cell}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    ),
    Button: ({ props, emit }) => (
      <button type="button" onClick={() => emit("press")}>
        {props.label}
      </button>
    ),
  },
  actions: { choose: async () => {}, approve: async () => {}, decline: async () => {} },
});

const text = tag<string>({ label: "chat.text" });

/** A reply's prose and surfaces. Its key is the text, so each piece builds once. */
const parts = resource({
  label: "chat.parts",
  config: { text: text.required },
  depends: { segments },
  factory: ({ segments }, { config }) => segments.run({ input: { text: config.text } }),
});

const askSpec = z.object({ spec: z.custom<Parameters<typeof Renderer>[0]["spec"]>() });

type SurfaceProps = {
  readonly thread: string;
  readonly block: string;
  readonly spec: Parameters<typeof Renderer>[0]["spec"];
  readonly used: boolean;
  readonly growing: boolean;
};

/** One surface. A tap goes to the server as a typed action, by the block's address. */
function Surface({ thread, block, spec, used, growing }: SurfaceProps) {
  const act = useRun(harnessApi["surface.act"]);
  return (
    <fieldset className="hs-surface" disabled={used || growing || act.isPending}>
      <JSONUIProvider
        registry={registry}
        handlers={Object.fromEntries(
          catalog.actionNames.map((action) => [
            action,
            (params: Record<string, unknown>) => {
              const read = actShape.safeParse({ action, params });
              if (read.success) act.run({ input: { thread, block, act: read.data } });
            },
          ]),
        )}
      >
        <Renderer spec={spec} registry={registry} loading={growing} />
      </JSONUIProvider>
    </fieldset>
  );
}

const Reply = memo(function Reply({
  thread,
  step,
  used,
}: {
  thread: string;
  step: Step;
  used: string;
}) {
  const shown = useData(parts({ text: step.text }));
  return (
    <div className="hs-reply">
      {shown.map((part, at) => {
        if (part.kind === "md") return <Markdown key={`md${at}`}>{part.text}</Markdown>;
        const block = `${step.id}#${part.n}`;
        return (
          <Surface
            key={block}
            thread={thread}
            block={block}
            spec={part.spec}
            used={used.split(" ").includes(block)}
            growing={!step.calls}
          />
        );
      })}
    </div>
  );
});

/** What a call shows: a question, another agent's thread, or one line. */
function CallRow({ thread, call }: { thread: string; call: Asked }) {
  if (call.name === "delegate") {
    return (
      <div className="hs-child">
        <Messages thread={`${thread}~${call.id}`} />
      </div>
    );
  }
  if (call.name !== askName) {
    return (
      <p className="hs-call">
        <code>{call.name}</code> {call.end ?? "runs"}
      </p>
    );
  }

  const asked = askSpec.safeParse(call.input);
  const answer = actShape.safeParse(call.result);
  return (
    <>
      {asked.success && (
        <Surface
          thread={thread}
          block={call.id}
          spec={asked.data.spec}
          used={call.end !== undefined}
          growing={false}
        />
      )}
      {call.end && (
        <p className="hs-call">
          <code>{askName}</code>{" "}
          {answer.success ? `result: ${JSON.stringify(answer.data)}` : String(call.result)}
        </p>
      )}
    </>
  );
}

/** The two ways to end a wait before its time. */
function EndWait({ thread, id, now, drop }: Record<"thread" | "id" | "now" | "drop", string>) {
  const end = useRun(harnessApi["wait.end"]);
  return (
    <>
      <button
        type="button"
        disabled={end.isPending}
        onClick={() => end.run({ input: { thread, id, how: "now" } })}
      >
        {now}
      </button>
      <button
        type="button"
        disabled={end.isPending}
        onClick={() => end.run({ input: { thread, id, how: "drop" } })}
      >
        {drop}
      </button>
    </>
  );
}

/** Where the turn stands, in one line. */
function Status({ thread, view, lost }: { thread: string; view: View; lost: boolean }) {
  const { turn } = view;
  if (lost) return <p className="hs-status">The link is down. Reconnecting.</p>;
  if (!turn) return null;
  if (turn.wait) {
    const { at, tries, of } = turn.wait;
    return (
      <div className="hs-wait">
        <p>
          <b>{turn.agent} waits.</b> {turn.note}
        </p>
        <p>
          Next try at {new Date(at).toLocaleTimeString()}. {tries} of {of} tries failed.
        </p>
        <EndWait thread={thread} id={turn.id} now="Try now" drop="Stop" />
      </div>
    );
  }

  const waits = view.items.some((i) => i.kind === "call" && i.name === askName && !i.end);
  const works = waits ? "waits for you" : "works";
  return (
    <p className="hs-status">
      {turn.agent} on {view.holder}: {turn.end ?? works} {turn.note}
    </p>
  );
}

function Messages({ thread }: { thread: string }) {
  const open = useData(harnessPage.threads.of({ id: thread }));
  if (!open) return null;

  const { view, lost } = open;
  const used = view.items.flatMap((i) => (i.kind === "user" && i.act ? [i.act.block] : []));
  return (
    <>
      {view.items.map((item) => {
        if (item.kind === "user") {
          return (
            <p key={item.id} className="hs-user">
              {item.text}
            </p>
          );
        }
        if (item.kind === "call") return <CallRow key={item.id} thread={thread} call={item} />;
        return <Reply key={item.id} thread={thread} step={item} used={used.join(" ")} />;
      })}
      <Status thread={thread} view={view} lost={lost} />
      {view.timers.map(({ id, at, text }) => (
        <div key={id} className="hs-wait">
          <p>
            <b>Goes out at {new Date(at).toLocaleString()}.</b> {text}
          </p>
          <EndWait thread={thread} id={id} now="Send now" drop="Take back" />
        </div>
      ))}
    </>
  );
}

export function Chat({ thread }: { thread: string }) {
  const send = useRun(harnessApi["thread.send"]);
  return (
    <main className="hs">
      <div className="hs-log">
        <div>
          <Messages thread={thread} />
        </div>
      </div>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget;
          const read = z
            .object({
              text: z.string().check(z.trim(), z.minLength(1)),
              agent: z.string(),
              after: z.optional(z.coerce.number()),
            })
            .safeParse(Object.fromEntries(new FormData(form)));
          if (!read.success) return;

          const { after, ...words } = read.data;
          send.run({ input: { thread, ...words, after: after || undefined } });
          form.reset();
        }}
      >
        <select name="agent" aria-label="Agent">
          <option value="tinker">Tinker</option>
          <option value="claude-code">Claude Code</option>
        </select>
        <select name="after" aria-label="When">
          <option value="0">Now</option>
          <option value="60000">In a minute</option>
          <option value="3600000">In an hour</option>
          <option value="86400000">In a day</option>
        </select>
        <input name="text" aria-label="Message" placeholder="Show me the plans" />
        <button type="submit">Send</button>
      </form>
    </main>
  );
}
