"use client";

import { ImmersiveShell } from "@/features/office/components/ImmersiveShell";
import { TaskBoardView, type TaskBoardViewProps } from "@/features/office/tasks/TaskBoardView";

export function KanbanImmersiveScreen({
  onClose,
  ...boardProps
}: Omit<TaskBoardViewProps, "variant"> & {
  onClose: () => void;
}) {
  return (
    <ImmersiveShell
      label="Kanban Board"
      onClose={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center"
      contentClassName="relative outline-none"
      closeButtonClassName="absolute -right-5 -top-5 z-10 flex h-10 w-10 items-center justify-center rounded-full border border-amber-400/20 bg-[#0e0b07]/90 text-amber-200/70 backdrop-blur-sm transition-colors hover:border-amber-400/40 hover:text-white"
    >
      <div className="flex h-[min(75vh,800px)] w-[min(80vw,1280px)] flex-col overflow-hidden rounded-2xl border border-amber-500/20 bg-[#0e0b07]/85 shadow-2xl backdrop-blur-md">
        <div className="min-h-0 flex-1">
          <TaskBoardView variant="immersive" {...boardProps} />
        </div>
      </div>
    </ImmersiveShell>
  );
}
