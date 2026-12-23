import { createFileRoute } from "@tanstack/react-router";

import { Thread } from "@/issues/board";

export const Route = createFileRoute("/issues/$team/$id")({
  component: () => {
    const { team, id } = Route.useParams();
    return <Thread teamId={team} issueId={id} />;
  },
});
