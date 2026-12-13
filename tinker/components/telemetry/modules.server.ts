import { resource } from "@tinkered/core";

/** The server's telemetry root starts its worker thread from this module. */
export const workerThreads = resource({
  label: "module:node:worker_threads",
  target: "scope",
  factory: async () => {
    const { Worker } = await import("node:worker_threads");

    return { Worker };
  },
});
