import type { ReactNode } from "react";
import { cn } from "./cn";

export interface PageHeaderProps {
  /** The page's one `<h1>`. */
  title: string;
  description?: string | undefined;
  /** Page-level actions (links or buttons), shown beside the title on wide screens. */
  actions?: ReactNode;
  className?: string;
}

/** Page title block: the single `<h1>` of a page, an optional introduction and optional actions. */
export function PageHeader({ title, description, actions, className }: PageHeaderProps) {
  return (
    <header
      className={cn("mb-6 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between", className)}
    >
      <div className="min-w-0">
        <h1 className="font-display text-2xl font-bold text-ink-900">{title}</h1>
        {description ? <p className="mt-2 max-w-prose text-ink-600">{description}</p> : null}
      </div>
      {actions ? <div className="flex flex-wrap gap-2">{actions}</div> : null}
    </header>
  );
}
