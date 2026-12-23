import { createFileRoute } from "@tanstack/react-router";

import { TodoList } from "@/todo/todo-list";

// The view reads the live list, so the route loads nothing.
export const Route = createFileRoute("/todo")({ component: TodoList });
