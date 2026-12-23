# File routes, a server draw, and models of features

Date: 2026-12-23. Asked by Duke: property tests,
model tests and tla-ts in the template; routes that
stay fast as more are added; TanStack Router SSR.

## Routes

- **Taken:** TanStack's file-based routes, with its
  plugin's `autoCodeSplitting`. A new route is split
  with no work.
- **Not taken:** `lazyRouteComponent` by hand. It is
  one more thing to forget for each route.
- **The hold:** `check:routes` reads the bundler's
  module list. It fails when a route's page is in
  the start code.

## The server draw

- **Precedent:** TanStack Router's own SSR
  (`createRequestHandler`, `RouterClient`), and
  TanStack Query's dehydrate and hydrate: the data
  goes with the HTML.
- **A root for each draw,** with the tab's capsules
  and the data its row read. The other way was to
  draw from the server's own cells in the request's
  session. That skips the guards of the boards, so a
  page could show a team to a person outside it.
- **Cost:** about 1 ms a page on the server.
- **Whole, not streamed.** No page here waits on a
  slow part.
- `index.html` stays Vite's: the server draws into
  its `#app`. So dev needs no server render.

## Models

- **Precedent:** QuickCheck's state machine tests
  (fast-check `commands`), and Amazon S3's use of a
  small model beside the real code (SOSP 2021).
- tla-ts reads the model, not the feature: it cannot
  run Core's transport (`Request`, timers).
- Eight bugs planted in the ops: the model tests
  found all eight, in each of eight runs. The tests
  written by hand found three.
