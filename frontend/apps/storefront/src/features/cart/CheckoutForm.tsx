"use client";

import { ApiError, type CheckoutResult } from "@cicek/api-client";
import {
  Alert,
  Button,
  Card,
  ErrorSummary,
  TextAreaField,
  TextField,
  type ErrorSummaryItem,
} from "@cicek/ui";
import { useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { z } from "zod";
import { localizeFieldErrors } from "@/lib/field-errors";
import { format } from "@/lib/format";
import { useI18n } from "@/lib/i18n/I18nProvider";
import type { Messages } from "@/lib/i18n/messages";
import { cartApi, cartKey, errorMessage } from "./api";

/** Mirrors the API's CheckoutRequestValidator; the server validates again (including the delivery window). */
export const checkoutSchema = z.object({
  recipientName: z.string().trim().min(1, "required").max(100, "tooLong"),
  recipientPhone: z
    .string()
    .trim()
    .min(1, "required")
    .max(32, "tooLong")
    .regex(/^\+?[0-9 ()-]{7,}$/, "invalidPhone"),
  addressLine: z.string().trim().min(1, "required").max(200, "tooLong"),
  district: z.string().trim().min(1, "required").max(100, "tooLong"),
  city: z.string().trim().min(1, "required").max(100, "tooLong"),
  postalCode: z.string().trim().max(16, "tooLong"),
  deliveryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "invalidDate"),
  giftMessage: z.string().trim().max(500, "tooLong"),
});

type FieldName = keyof z.infer<typeof checkoutSchema>;

function todayIso() {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}

export function CheckoutForm() {
  const t = useI18n().messages.market;
  const queryClient = useQueryClient();
  // One key per checkout attempt: resubmitting (double click, retry after a network error) returns the same orders.
  const [idempotencyKey] = useState(() => crypto.randomUUID());
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<FieldName, string[]>>>({});
  const [formError, setFormError] = useState<{
    message: string;
    reviewCart: boolean;
    checkOrders: boolean;
    signIn: boolean;
  } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<CheckoutResult | null>(null);
  const [invalidAttempts, setInvalidAttempts] = useState(0);
  // After an uncertain outcome the server may already hold the order for this key, and it replays the ORIGINAL order for the
  // same key whatever the new body says. Editing would then silently show a success for details that were not used, so the
  // fields are locked: only the unchanged request can be resent.
  const [locked, setLocked] = useState(false);
  // Synchronous guard: two submit events in the same tick would both see `submitting === false`. Held until the request settles.
  const inFlight = useRef(false);
  const successHeading = useRef<HTMLDivElement>(null);
  const formErrorRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (result) successHeading.current?.focus();
  }, [result]);

  // A server-side refusal appears at the top of a long form while the submit button is at the bottom: bring it into view.
  useEffect(() => {
    if (formError) formErrorRef.current?.focus();
  }, [formError]);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current) return;
    inFlight.current = true;
    setFormError(null);
    const values = Object.fromEntries(new FormData(event.currentTarget)) as Record<FieldName, string>;
    const parsed = checkoutSchema.safeParse(values);
    if (!parsed.success) {
      const errors: Partial<Record<FieldName, string[]>> = {};
      for (const issue of parsed.error.issues) {
        const field = issue.path[0] as FieldName;
        const key = issue.message as keyof typeof t.checkout.errors;
        (errors[field] ??= []).push(t.checkout.errors[key] ?? issue.message);
      }
      setFieldErrors(errors);
      setInvalidAttempts((n) => n + 1);
      inFlight.current = false;
      return;
    }

    setFieldErrors({});
    setSubmitting(true);
    try {
      const data = parsed.data;
      const checkout = await cartApi.checkout(
        {
          ...data,
          postalCode: data.postalCode || null,
          giftMessage: data.giftMessage || null,
        },
        idempotencyKey,
      );
      setResult(checkout);
      await queryClient.invalidateQueries({ queryKey: cartKey });
      await queryClient.invalidateQueries({ queryKey: ["orders"] });
    } catch (error) {
      if (
        error instanceof ApiError &&
        error.kind === "validation" &&
        Object.keys(error.fieldErrors).length > 0
      ) {
        setFieldErrors(localizeFieldErrors<FieldName>(error.fieldErrors, t.common.invalidValue));
        setInvalidAttempts((n) => n + 1);
        // A validation answer proves the server holds no order for this key (it replays before validating), so editing is safe.
        setLocked(false);
      } else {
        setLocked(error instanceof ApiError && isUncertain(error));
        const reviewCart = needsCartReview(error);
        // An empty or changed cart after a lost answer may mean the order exists: point to the orders.
        const checkOrders =
          error instanceof ApiError &&
          (isUncertain(error) ||
            error.code === "checkout.cart_empty" ||
            error.code === "checkout.cart_changed");
        // The session is gone: nothing was created. The entries stay on this page; signing in again is a full navigation back to
        // checkout, where the form starts empty (persisting the entries is not part of this change).
        const signIn = error instanceof ApiError && error.kind === "unauthorized";
        setFormError({ message: checkoutErrorMessage(error, t), reviewCart, checkOrders, signIn });
        // What the cart and the order list hold may no longer be what the cache says (another tab edited or consumed the cart):
        // reload them now, so the pages this message links to do not show a stale answer for the rest of the freshness window.
        if (reviewCart || (error instanceof ApiError && error.code === "checkout.cart_empty")) {
          void queryClient.invalidateQueries({ queryKey: cartKey });
        }
        if (checkOrders) void queryClient.invalidateQueries({ queryKey: ["orders"] });
      }
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  }

  if (result) {
    return (
      <Card className="flex flex-col gap-4">
        <div ref={successHeading} tabIndex={-1} className="outline-none">
          <Alert tone="success" title={t.checkout.successTitle}>
            {format(t.checkout.successDescription, { count: result.orders.length })}
          </Alert>
        </div>
        <Alert tone="info">{t.checkout.successPaymentNote}</Alert>
        <ul className="list-inside list-disc">
          {result.orders.map((order) => (
            <li key={order.orderNumber}>
              <Link
                href={`/account/orders/${order.orderNumber}`}
                className="font-medium text-brand-700 hover:underline"
              >
                {order.orderNumber}
              </Link>{" "}
              — {order.shopName}
            </li>
          ))}
        </ul>
        <Link href="/account/orders" className="font-medium text-brand-700 hover:underline">
          {t.checkout.viewOrders}
        </Link>
      </Card>
    );
  }

  const summaryItems: ErrorSummaryItem[] = (Object.keys(fieldErrors) as FieldName[]).flatMap((name) => {
    const message = fieldErrors[name]?.[0];
    return message ? [{ field: name, message }] : [];
  });
  const field = (name: FieldName) => ({ name, errors: fieldErrors[name], readOnly: locked });
  return (
    <Card>
      <form onSubmit={onSubmit} noValidate aria-busy={submitting} className="grid gap-5 sm:grid-cols-2">
        <div className="sm:col-span-2">
          <Alert tone="info">{t.checkout.paymentNotice}</Alert>
        </div>
        <div className="sm:col-span-2 empty:hidden">
          <ErrorSummary title={t.checkout.errorSummary} items={summaryItems} focusSignal={invalidAttempts} />
        </div>
        {formError ? (
          <div ref={formErrorRef} tabIndex={-1} className="outline-none sm:col-span-2">
            <Alert tone="error">
              {formError.message}
              {formError.checkOrders ? (
                <>
                  {" "}
                  <Link href="/account/orders" className="font-semibold underline">
                    {t.checkout.viewOrders}
                  </Link>
                </>
              ) : null}
              {formError.signIn ? (
                <>
                  {" "}
                  <Link href="/login?next=%2Fcheckout" className="font-semibold underline">
                    {t.checkout.signInAgain}
                  </Link>
                </>
              ) : null}
              {formError.reviewCart ? (
                <>
                  {" "}
                  <Link href="/cart" className="font-semibold underline">
                    {t.checkout.reviewCart}
                  </Link>
                </>
              ) : null}
            </Alert>
          </div>
        ) : null}
        <TextField
          label={t.checkout.recipientName}
          required
          autoComplete="name"
          {...field("recipientName")}
        />
        <TextField
          label={t.checkout.recipientPhone}
          required
          type="tel"
          autoComplete="tel"
          {...field("recipientPhone")}
        />
        <div className="sm:col-span-2">
          <TextField
            label={t.checkout.addressLine}
            required
            autoComplete="street-address"
            {...field("addressLine")}
          />
        </div>
        <TextField label={t.checkout.district} required {...field("district")} />
        <TextField label={t.checkout.city} required autoComplete="address-level1" {...field("city")} />
        <TextField label={t.checkout.postalCode} autoComplete="postal-code" {...field("postalCode")} />
        <TextField
          label={t.checkout.deliveryDate}
          required
          type="date"
          min={todayIso()}
          {...field("deliveryDate")}
        />
        <div className="sm:col-span-2">
          <TextAreaField
            label={t.checkout.giftMessage}
            hint={t.checkout.giftMessageHint}
            maxLength={500}
            {...field("giftMessage")}
          />
        </div>
        <div className="sm:col-span-2">
          <Button type="submit" loading={submitting}>
            {t.checkout.submit}
          </Button>
        </div>
      </form>
    </Card>
  );
}

/**
 * A network failure or a 5xx after the request left the browser does not tell us whether the order was created. Say so,
 * and tell the customer that resending the same form is safe (the Idempotency-Key makes the server return the original orders).
 */
export function checkoutErrorMessage(error: unknown, t: Messages["market"]): string {
  if (error instanceof ApiError && isUncertain(error)) return t.checkout.uncertain;
  return errorMessage(error, t);
}

function isUncertain(error: ApiError): boolean {
  if (error.code === "service.busy" || error.code === "rate_limited") return false;
  return error.kind === "network" || error.kind === "unavailable";
}

/** Conflicts that are resolved in the cart (price, stock, availability), not in this form. */
function needsCartReview(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    [
      "checkout.price_changed",
      "checkout.insufficient_stock",
      "checkout.items_unavailable",
      "checkout.cart_changed",
    ].includes(error.code ?? "")
  );
}
