import { createFileRoute } from "@tanstack/react-router";

import { IssuesHome } from "@/issues/board";

export const Route = createFileRoute("/issues/")({ component: IssuesHome });
