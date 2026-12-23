import { createFileRoute, Outlet } from "@tanstack/react-router";

import { Board } from "@/issues/board";

// The team's page, then the open thread beside it. The child route draws in this `Outlet`, so a
// page of the feature knows nothing about the route tree.
export const Route = createFileRoute("/issues/$team")({
  component: () => (
    <>
      <Board teamId={Route.useParams().team} />
      <Outlet />
    </>
  ),
});
