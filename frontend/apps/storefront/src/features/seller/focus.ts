import { useEffect, type RefObject } from "react";

/** After a failed submit (`attempt` counts failures), move focus to the first invalid field of the form. */
export function useFocusFirstInvalid(form: RefObject<HTMLElement | null>, attempt: number) {
  useEffect(() => {
    if (attempt > 0) form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [form, attempt]);
}

/** Moves focus to a status or error message when it appears, so keyboard and screen reader users land on the outcome. */
export function useFocusWhen(target: RefObject<HTMLElement | null>, condition: unknown) {
  useEffect(() => {
    if (condition) target.current?.focus();
  }, [target, condition]);
}
