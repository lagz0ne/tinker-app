import { createRootRouteWithContext, Outlet } from "@tanstack/react-router";
import type { Scope } from "@tinkered/core";

export const Route = createRootRouteWithContext<{ scope: Scope.Starting }>()({ component: Outlet });
