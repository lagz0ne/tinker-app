import { createFileRoute } from "@tanstack/react-router";

import { greet } from "@/greet";
import { Greeting } from "@/greet/greeting";

export const Route = createFileRoute("/")({
  loader: ({ context, abortController }) =>
    context.scope.run(greet.api.greet, {
      input: { name: "world" },
      signal: abortController.signal,
    }),
  component: () => <Greeting text={Route.useLoaderData().text} />,
});
