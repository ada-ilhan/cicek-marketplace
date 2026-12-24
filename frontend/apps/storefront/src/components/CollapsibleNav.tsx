"use client";

import { cn } from "@cicek/ui";
import { usePathname } from "next/navigation";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";

/**
 * A navigation landmark that is a horizontal bar from the `md` breakpoint and collapses behind a disclosure button on
 * phones (aria-expanded/aria-controls; not a modal, so focus is not trapped and no menu roles are used). `brand` is the
 * leading item of the row (the site name, or a section title) and shares the row with the toggle. The panel closes on
 * navigation and on Escape; Escape also returns focus to the toggle.
 */
export function CollapsibleNav({
  brand,
  label,
  toggleLabel,
  className,
  children,
}: {
  brand: ReactNode;
  /** Accessible name of the navigation landmark; must differ from every other landmark on the page. */
  label: string;
  toggleLabel: string;
  className?: string;
  /** The `<li>` items. */
  children: ReactNode;
}) {
  const pathname = usePathname();
  const panelId = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLDivElement>(null);
  // "Open for" one path, so navigating anywhere closes the panel without an effect.
  const [openPath, setOpenPath] = useState<string | null>(null);
  const open = openPath === pathname;

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      // Only while focus is inside this navigation (an open dialog elsewhere keeps its own Escape behaviour).
      if (event.key !== "Escape" || !root.current?.contains(document.activeElement)) return;
      setOpenPath(null);
      toggle.current?.focus();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  return (
    <div ref={root} className={cn("flex flex-wrap items-center justify-between gap-x-4 gap-y-2", className)}>
      {brand}
      <button
        ref={toggle}
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpenPath(open ? null : pathname)}
        className="inline-flex min-h-11 min-w-11 items-center gap-2 rounded-control border border-border-strong px-3 text-sm font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus md:hidden"
      >
        <svg
          viewBox="0 0 24 24"
          aria-hidden="true"
          className="size-5"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
        >
          {open ? <path d="M6 6l12 12M18 6L6 18" /> : <path d="M4 7h16M4 12h16M4 17h16" />}
        </svg>
        {toggleLabel}
      </button>
      {/* The landmark itself is hidden while closed on a phone, so no empty navigation is announced. */}
      <nav
        id={panelId}
        aria-label={label}
        className={cn(open ? "block" : "hidden", "w-full md:block md:w-auto")}
      >
        <ul className="flex flex-col gap-1 text-sm font-medium md:flex-row md:flex-wrap md:items-center">
          {children}
        </ul>
      </nav>
    </div>
  );
}
