import type { ReactNode } from "react";
import styles from "./workspace-page.module.css";

/** Shared page hierarchy, matching the Knowledge and Connections workspaces. */
export function WorkspacePageHeader({ eyebrow, title, description, actions, compact = false, headingLevel = 1, className = "" }: {
  eyebrow: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  compact?: boolean;
  headingLevel?: 1 | 2;
  className?: string;
}) {
  const Heading = headingLevel === 2 ? "h2" : "h1";
  return (
    <header className={`${styles.header} ${compact ? styles.compact : ""} ${className}`} data-workspace-header={compact ? "compact" : "standard"}>
      <div className={styles.copy}>
        <div className={styles.eyebrow}>{eyebrow}</div>
        <Heading className={styles.title}>{title}</Heading>
        {description ? <div className={styles.description}>{description}</div> : null}
      </div>
      {actions ? <div className={styles.actions}>{actions}</div> : null}
    </header>
  );
}
