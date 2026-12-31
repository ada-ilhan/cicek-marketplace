"use client";

import { ApiError } from "@cicek/api-client";
import { Alert, Button, ErrorSummary, TextField, type ErrorSummaryItem } from "@cicek/ui";
import { useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { hardNavigate } from "@/lib/hard-navigation";
import { announceSessionChange } from "@/lib/session-signal";
import { useI18n } from "@/lib/i18n/I18nProvider";
import type { Messages } from "@/lib/i18n/messages";
import { safeRedirectPath } from "@/lib/security";
import { PORTAL_MISCONFIGURED, PORTAL_POLICY_MISMATCH } from "@/lib/session-contract";
import { authApi, currentUserKey } from "./api";
import { loginSchema, registerSchema } from "./schemas";

type Mode = "login" | "register";
type FieldErrors = Partial<Record<"email" | "password", string[]>>;
type AuthErrorMessages = Messages["auth"]["errors"];

function translateFieldMessage(code: string, messages: AuthErrorMessages): string {
  return code in messages ? messages[code as keyof AuthErrorMessages] : code;
}

function messageForError(error: unknown, messages: AuthErrorMessages): string {
  if (!(error instanceof ApiError)) return messages.generic;
  if (error.code === "auth.invalid_credentials") return messages.invalidCredentials;
  if (error.code === "auth.email_taken") return messages.emailTaken;
  if (error.code === PORTAL_MISCONFIGURED) return messages.portalMisconfigured;
  if (error.code === PORTAL_POLICY_MISMATCH) return messages.portalPolicyMismatch;
  if (error.kind === "rate_limited") return messages.rateLimited;
  if (error.kind === "unavailable" || error.kind === "network") return messages.unavailable;
  return messages.generic;
}

/** Login and registration share validation, error mapping and post-success navigation. */
export function AuthForm({
  mode,
  homePath,
  registration = true,
}: {
  mode: Mode;
  homePath: string;
  /** Whether this portal serves the registration page (the administrator portal does not). */
  registration?: boolean;
}) {
  const { messages } = useI18n();
  const t = messages.auth;
  const searchParams = useSearchParams();
  const queryClient = useQueryClient();
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // Counts failed field validations: the error summary takes focus once per failed attempt (never while typing).
  const [invalidAttempts, setInvalidAttempts] = useState(0);
  // State updates are asynchronous, so two submit events (Enter and a click, or a double click) can both be handled before a
  // re-render. The ref is the synchronous guard; `submitting` only mirrors it for the UI.
  const inFlight = useRef(false);

  function release() {
    inFlight.current = false;
    setSubmitting(false);
  }

  // A page restored from the back/forward cache after a successful sign-in still carries the held guard: let the user act again.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      inFlight.current = false;
      setSubmitting(false);
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current) return;
    inFlight.current = true;
    setFormError(null);
    const form = new FormData(event.currentTarget);
    const values = { email: String(form.get("email") ?? ""), password: String(form.get("password") ?? "") };

    const parsed = (mode === "login" ? loginSchema : registerSchema).safeParse(values);
    if (!parsed.success) {
      inFlight.current = false;
      const errors: FieldErrors = {};
      for (const issue of parsed.error.issues) {
        const field = issue.path[0] as keyof FieldErrors;
        (errors[field] ??= []).push(translateFieldMessage(issue.message, t.errors));
      }
      setFieldErrors(errors);
      setInvalidAttempts((n) => n + 1);
      return;
    }

    setFieldErrors({});
    setSubmitting(true);
    try {
      const { user } =
        mode === "login" ? await authApi.login(parsed.data) : await authApi.register(parsed.data);
      queryClient.setQueryData(currentUserKey, user);
      announceSessionChange();
      hardNavigate(safeRedirectPath(searchParams.get("next"), homePath));
      // Success: the guard and the pending state stay in place until the page is replaced, so nothing can start a second
      // authentication (and a second session family) while the full-page navigation is under way.
    } catch (error) {
      release();
      if (
        error instanceof ApiError &&
        error.kind === "validation" &&
        Object.keys(error.fieldErrors).length > 0
      ) {
        setFieldErrors({
          email: error.fieldErrors.email ? [t.errors.invalid_email] : undefined,
          password: error.fieldErrors.password ? [t.errors.password_too_short] : undefined,
        });
        setInvalidAttempts((n) => n + 1);
      } else {
        setFormError(messageForError(error, t.errors));
      }
    }
  }

  const summaryItems: ErrorSummaryItem[] = (["email", "password"] as const).flatMap((field) => {
    const message = fieldErrors[field]?.[0];
    return message ? [{ field, message }] : [];
  });

  return (
    <form
      onSubmit={onSubmit}
      noValidate
      className="flex flex-col gap-5"
      aria-describedby={formError ? "auth-form-error" : undefined}
      aria-busy={submitting || undefined}
    >
      <ErrorSummary title={t.errorSummary} items={summaryItems} focusSignal={invalidAttempts} />
      {formError ? (
        <div id="auth-form-error">
          <Alert tone="error">{formError}</Alert>
        </div>
      ) : null}
      <TextField
        label={t.email}
        name="email"
        type="email"
        autoComplete="email"
        required
        readOnly={submitting}
        errors={fieldErrors.email}
      />
      <TextField
        label={t.password}
        name="password"
        type="password"
        autoComplete={mode === "login" ? "current-password" : "new-password"}
        required
        readOnly={submitting}
        hint={mode === "register" ? t.passwordHint : undefined}
        errors={fieldErrors.password}
      />
      <Button type="submit" loading={submitting}>
        {mode === "login" ? t.submitLogin : t.submitRegister}
      </Button>
      {(mode === "register" || registration) && (
        <Link
          href={mode === "login" ? "/register" : "/login"}
          className="text-center text-sm font-medium text-brand-700 hover:underline"
        >
          {mode === "login" ? t.switchToRegister : t.switchToLogin}
        </Link>
      )}
    </form>
  );
}
