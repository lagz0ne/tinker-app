/**
 * The client files the build put inside the binary. `NODE_ENV` here is the build's `--define`, not
 * the runtime env: only the binary loads them. Dev and tests have none (Vite serves the page).
 */
const built =
  process.env.NODE_ENV === "production"
    ? await import("./client-files.gen")
    : { default: {}, preloads: {} };

const files: Record<string, string> = built.default;

/** By route id: the files its page needs beyond the start code, for the HTML to ask for at once. */
export const preloads: Readonly<Record<string, readonly string[]>> = built.preloads;

/** Hashed assets never change; any other file is read fresh, so a deploy reaches the next load. */
const immutable = { "cache-control": "public, max-age=31536000, immutable" };
const fresh = { "cache-control": "no-cache" };

/** Each client file as a static route. */
export const pages: Record<string, Response> = {};

for (const [path, file] of Object.entries(files)) {
  pages[path] = new Response(Bun.file(file), {
    headers: path.startsWith("/assets/") ? immutable : fresh,
  });
}

const index = files["/index.html"];

/**
 * The page's HTML with nothing drawn in it: the server draws each first screen into it. Dev and
 * tests have no built page, so the least one stands in.
 */
export const shell = index
  ? await Bun.file(index).text()
  : '<html><head></head><body><div id="app"></div></body></html>';

/** Every path is a page that the server draws, once there is a built page to draw into. */
export const paths = index ? ["/*"] : [];
