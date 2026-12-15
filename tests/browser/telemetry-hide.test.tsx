import { createScope } from "@tinkered/core";
import { expect, test } from "vite-plus/test";

import { pageHide } from "~/components/telemetry/settings";

test("the default page hide calls its listener on pagehide, not on a visible visibilitychange, and never after its stop (ADR 0206 d5, d6)", async () => {
  const app = createScope();
  const stop = new AbortController();
  const calls: string[] = [];
  app.resolve(pageHide)(() => calls.push(document.visibilityState), stop.signal);

  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new PageTransitionEvent("pagehide"));
  stop.abort();
  window.dispatchEvent(new PageTransitionEvent("pagehide"));
  document.dispatchEvent(new Event("visibilitychange"));
  await app.close();

  expect(calls).toEqual(["visible"]);
});
