"use client";

import { TaskBoardView, type TaskBoardViewProps } from "@/features/office/tasks/TaskBoardView";

export function TaskBoardPanel(props: Omit<TaskBoardViewProps, "variant">) {
  return <TaskBoardView variant="panel" {...props} />;
}
