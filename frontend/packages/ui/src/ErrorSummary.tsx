"use client";

import { useEffect, useRef } from "react";
import { cn } from "./cn";

export interface ErrorSummaryItem {
  /** The `name` of the form control the message belongs to. */
  field: string;
  message: string;
}

export interface ErrorSummaryProps {
  /** Localized by the caller: the shared UI has no built-in language. */
  title: string;
  items: readonly ErrorSummaryItem[];
  /**
   * Changes on every failed submit. Focus moves to the summary when it changes (and the summary is shown), so a keyboard or
   * screen-reader user lands on the problems once per attempt and never while typing.
   */
  focusSignal: number;
  className?: string;
}

/** Summary of the field errors of one form: each entry moves focus to its control. Renders nothing without errors. */
export function ErrorSummary({ title, items, focusSignal, className }: ErrorSummaryProps) {
  const ref = useRef<HTMLDivElement>(null);
  const shown = items.length > 0;

  useEffect(() => {
    if (shown && focusSignal > 0) ref.current?.focus();
  }, [shown, focusSignal]);

  if (!shown) return null;

  function focusField(field: string) {
    const control = ref.current?.closest("form")?.elements.namedItem(field);
    if (control instanceof HTMLElement) control.focus();
  }

  return (
    <div
      ref={ref}
      tabIndex={-1}
      role="alert"
      className={cn(
        "rounded-control border border-danger-200 bg-danger-50 px-4 py-3 text-sm text-danger-800",
        "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus",
        className,
      )}
    >
      <p className="font-semibold">{title}</p>
      <ul className="mt-1 list-disc ps-5">
        {items.map((item) => (
          <li key={item.field}>
            <a
              href={`#${item.field}`}
              className="underline"
              onClick={(event) => {
                event.preventDefault();
                focusField(item.field);
              }}
            >
              {item.message}
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}
