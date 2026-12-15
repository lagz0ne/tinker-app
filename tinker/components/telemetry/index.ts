import { capsule } from "@tinkered/core";

import { logConsole } from "./console";
import { queueSink } from "./observer";
import { logSpans, pageHide, sampleRatio, telemetryService, telemetrySide } from "./settings";

export type { Telemetry } from "./records";
export { exportHealth } from "./health";

/**
 * The tab's telemetry: it sends its own spans and logs to the server's route, on a 5 s timer, at
 * once when a full batch waits, and when `hide` says the page is hidden (ADR 0206).
 */
export const telemetry = {
  browser: capsule({
    label: "telemetry",
    config: {
      service: telemetryService.required,
      console: logConsole,
      spans: logSpans,
      sampleRatio,
      hide: pageHide,
    },
    tags: [telemetrySide("browser")],
    hooks: queueSink,
  }),
};
