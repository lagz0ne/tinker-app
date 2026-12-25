import { createFileRoute } from "@tanstack/react-router";

import { Chat } from "@/harness/chat";
import { harnessPage } from "@/harness/client";

export const Route = createFileRoute("/harness/$thread")({
  // The tab follows the thread; a render on the server has no log to show.
  ssr: false,
  loader: ({ context, params }) => context.scope.run(harnessPage.open, { input: params }),
  component: () => <Chat thread={Route.useParams().thread} />,
});
