"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Alert } from "./Feedback";
import { Button } from "./Button";
import { TextAreaField } from "./Fields";

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  children?: ReactNode;
  confirmLabel: string;
  cancelLabel: string;
  /** When set, a reason field is shown and must be filled before confirming. */
  reason?: { label: string; requiredMessage: string };
  /** Visual emphasis of the confirm button (destructive actions use "secondary" to avoid inviting a click). */
  confirmVariant?: "primary" | "secondary";
  busy?: boolean;
  /** Server error to show inside the dialog (e.g. a conflict). */
  error?: string | null;
  onConfirm: (reason: string) => void;
  onCancel: () => void;
}

const FOCUSABLE = 'button:not([disabled]), textarea, input, select, [href], [tabindex]:not([tabindex="-1"])';

/** Elements made inert by open dialogs, with how many dialogs hold each (an element that was inert before is never touched). */
const inertHolders = new Map<Element, number>();
let openDialogs = 0;
let savedOverflow = "";

/** Makes everything outside `overlay` inert and locks page scrolling; returns the function that gives both back. */
function isolatePage(overlay: HTMLElement): () => void {
  const held: Element[] = [];
  for (let node: HTMLElement | null = overlay; node && node !== document.body; node = node.parentElement) {
    const parent: HTMLElement | null = node.parentElement;
    if (!parent) break;
    for (const sibling of Array.from(parent.children)) {
      if (sibling === node) continue;
      const holders = inertHolders.get(sibling) ?? 0;
      if (holders === 0 && sibling.hasAttribute("inert")) continue;
      inertHolders.set(sibling, holders + 1);
      sibling.setAttribute("inert", "");
      held.push(sibling);
    }
  }

  if (openDialogs++ === 0) {
    savedOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
  }
  return () => {
    for (const element of held) {
      const holders = (inertHolders.get(element) ?? 1) - 1;
      if (holders > 0) inertHolders.set(element, holders);
      else {
        inertHolders.delete(element);
        element.removeAttribute("inert");
      }
    }
    if (--openDialogs === 0) document.body.style.overflow = savedOverflow;
  };
}
/**
 * Modal confirmation for important actions. Accessible: role="dialog" with aria-modal and a labelled title, focus moves
 * into the dialog and is trapped while it is open, Escape cancels, and focus returns to the trigger afterwards.
 */
export function ConfirmDialog({
  open,
  title,
  children,
  confirmLabel,
  cancelLabel,
  reason,
  confirmVariant = "primary",
  busy = false,
  error,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const titleId = useId();
  const bodyId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const [reasonText, setReasonText] = useState("");
  const [reasonError, setReasonError] = useState<string | null>(null);

  // While open, the rest of the page is inert (not focusable, not clickable, hidden from assistive technology) and the page
  // behind does not scroll. The element that had focus is remembered BEFORE the page becomes inert (a browser moves focus off
  // an element that turns inert), and on close the page is live again before focus returns to it.
  // Several dialogs can be open at once: what they share is counted, so closing one never frees what another still holds.
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement as HTMLElement | null;
    const overlay = panelRef.current?.parentElement;
    const release = overlay ? isolatePage(overlay) : undefined;
    setReasonText("");
    setReasonError(null);
    panelRef.current?.querySelector<HTMLElement>("textarea, button")?.focus();
    return () => {
      release?.();
      previous?.focus();
    };
  }, [open]);

  // Keyboard handling needs focus inside the dialog: when focus fell to the page (a click on plain text, or the confirm button
  // being disabled while the action runs), it returns to the dialog as soon as the action has settled or an error is shown.
  useEffect(() => {
    const panel = panelRef.current;
    if (!open || busy || !panel) return;
    if (!panel.contains(document.activeElement)) panel.focus();
  }, [open, busy, error]);

  if (!open) return null;

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape" && !busy) {
      event.stopPropagation();
      onCancel();
      return;
    }

    if (event.key !== "Tab") return;
    const items = [...(panelRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];
    const first = items[0];
    const last = items[items.length - 1];
    if (!first || !last) return;
    // The panel itself counts as a boundary (it holds focus after a click on plain text or while the action runs).
    const atPanel = document.activeElement === panelRef.current;
    if (event.shiftKey && (atPanel || document.activeElement === first)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (atPanel || document.activeElement === last)) {
      event.preventDefault();
      first.focus();
    }
  }

  function submit() {
    if (reason && !reasonText.trim()) {
      setReasonError(reason.requiredMessage);
      panelRef.current?.querySelector<HTMLElement>("textarea")?.focus();
      return;
    }
    onConfirm(reasonText.trim());
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-ink-900/50 p-4"
      onKeyDown={onKeyDown}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={children ? bodyId : undefined}
        tabIndex={-1}
        className="flex max-h-[calc(100dvh-2rem)] w-full max-w-md flex-col gap-4 overflow-y-auto rounded-card bg-surface p-6 shadow-xl outline-none"
      >
        <h2 id={titleId} className="text-lg font-semibold">
          {title}
        </h2>
        {children ? (
          <div id={bodyId} className="text-sm text-ink-600">
            {children}
          </div>
        ) : null}
        {reason ? (
          <TextAreaField
            label={reason.label}
            value={reasonText}
            maxLength={500}
            rows={3}
            errors={reasonError ? [reasonError] : undefined}
            onChange={(e) => setReasonText(e.target.value)}
          />
        ) : null}
        {error ? <Alert tone="error">{error}</Alert> : null}
        <div className="flex flex-wrap justify-end gap-3">
          <Button variant="secondary" onClick={onCancel} disabled={busy}>
            {cancelLabel}
          </Button>
          <Button variant={confirmVariant} onClick={submit} loading={busy}>
            {confirmLabel}
          </Button>
        </div>
      </div>
    </div>
  );
}
