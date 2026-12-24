import { pages as built } from "@tinkered/bun/pages";
import { z } from "zod/mini";

/** The page's files that `tinker build` put in the binary. Dev and tests have none (Vite serves
 * the page). The server draws every path that is no file, so `/*` is not the empty page here. */
const { "/*": index, "/preloads.json": late, ...files } = built;
export const pages = files;

/** By route id: the files its page needs beyond the start code, for the HTML to ask for at once.
 * `scripts/client-meta.ts` writes them. */
export const preloads = z
  .record(z.string(), z.array(z.string()))
  .parse(late ? await late.json() : {});

/**
 * The page's HTML with nothing drawn in it: the server draws each first screen into it. Dev and
 * tests have no built page, so the least one stands in.
 */
export const shell = index
  ? await index.text()
  : '<html><head></head><body><div id="app"></div></body></html>';

/** Every path is a page that the server draws, once there is a built page to draw into. */
export const paths = index ? ["/*"] : [];
