"use client";

import { ApiError, type ShopManagement } from "@cicek/api-client";
import { Alert, Button, Card, EmptyState, ErrorState, Spinner, TextAreaField, TextField } from "@cicek/ui";
import { useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useRef, useState, type FormEvent } from "react";
import { ShopStatusBadge } from "@/components/StatusBadge";
import { errorMessage } from "@/features/cart/api";
import { bffFetch } from "@/lib/bff-client";
import { localizeFieldErrors } from "@/lib/field-errors";
import { format } from "@/lib/format";
import { useI18n } from "@/lib/i18n/I18nProvider";
import { sellerKeys, useMyShops } from "./api";
import { profileSchema, validationMessage, type ProfileField } from "./profile";
import { useFocusFirstInvalid, useFocusWhen } from "./focus";
import { hasPendingApplication, rolePermits, sortByAttention } from "./shop-policy";

export function SellerHome() {
  const t = useI18n().messages.market;
  const shops = useMyShops();
  // Kept here, not in the form: once the list reloads with the new application the form is replaced by the pending
  // notice, and the confirmation (with its link) must not disappear with it.
  const [created, setCreated] = useState<ShopManagement | null>(null);
  const confirmation = useRef<HTMLDivElement>(null);
  useFocusWhen(confirmation, created);

  return (
    <div className="flex flex-col gap-8">
      <section className="flex flex-col gap-4">
        <h2 className="text-xl font-semibold">{t.seller.myShops}</h2>
        {shops.isPending ? (
          <Spinner label={t.common.loading} />
        ) : shops.isError ? (
          <ErrorState
            title={t.common.loadError}
            onRetry={() => void shops.refetch()}
            retryLabel={t.common.retry}
          />
        ) : shops.data.length === 0 ? (
          <EmptyState title={t.seller.noShopsTitle} description={t.seller.noShopsDescription} />
        ) : (
          <ul className="grid gap-4 sm:grid-cols-2">
            {sortByAttention(shops.data).map((shop) => (
              <li key={shop.id}>
                <ShopCard shop={shop} />
              </li>
            ))}
          </ul>
        )}
      </section>
      {/* While the list loads the form is not offered (it could be refused as a second pending application); if the list
          cannot be loaded the form stays available and the server decides. */}
      {created ? (
        <div ref={confirmation} tabIndex={-1} className="outline-none">
          <Alert tone="success">
            {t.seller.pendingNotice}{" "}
            <Link href={`/seller/shops/${created.id}`} className="font-semibold underline">
              {t.seller.viewApplication}
            </Link>
          </Alert>
        </div>
      ) : null}
      {shops.isPending ? null : shops.isSuccess && hasPendingApplication(shops.data) ? (
        <Alert tone="info">{t.seller.applyPendingBlock}</Alert>
      ) : (
        <ShopApplicationForm onCreated={setCreated} />
      )}
    </div>
  );
}

function ShopCard({ shop }: { shop: ShopManagement }) {
  const t = useI18n().messages.market.seller;
  return (
    <Card className="flex h-full flex-col gap-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="break-words font-semibold">{shop.name}</p>
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <ShopStatusBadge status={shop.status} labels={t.shopStatuses} />
            {shop.myRole ? (
              <span className="text-xs text-ink-600">
                {format(t.yourRole, { role: t.roles[shop.myRole] })}
              </span>
            ) : null}
          </div>
        </div>
        <Link
          href={`/seller/shops/${shop.id}`}
          className="inline-flex min-h-11 items-center font-medium text-brand-700 hover:underline"
        >
          {t.manage}
        </Link>
      </div>
      {shop.status === "Rejected" ? (
        <p className="text-sm text-ink-700">
          <strong>{t.rejectionReasonLabel}:</strong> {shop.statusReason ?? "—"}
          {rolePermits(shop.myRole, "manageProfile") ? (
            <span className="mt-1 block text-ink-600">{t.resubmitHint}</span>
          ) : null}
        </p>
      ) : null}
      {shop.status === "Suspended" ? <p className="text-sm text-ink-600">{t.suspendedHint}</p> : null}
    </Card>
  );
}

function ShopApplicationForm({ onCreated }: { onCreated: (shop: ShopManagement) => void }) {
  const { messages } = useI18n();
  const t = messages.market;
  const queryClient = useQueryClient();
  const [errors, setErrors] = useState<Partial<Record<ProfileField, string[]>>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const formRef = useRef<HTMLFormElement>(null);
  const errorBox = useRef<HTMLDivElement>(null);
  useFocusFirstInvalid(formRef, attempt);
  useFocusWhen(errorBox, formError);
  // Synchronous guard: two submit events in the same tick would both see `submitting === false`.
  const inFlight = useRef(false);
  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current) return;
    const form = event.currentTarget;
    const parsed = profileSchema.safeParse(Object.fromEntries(new FormData(form)));
    if (!parsed.success) {
      const next: Partial<Record<ProfileField, string[]>> = {};
      for (const issue of parsed.error.issues) {
        const name = issue.path[0] as ProfileField;
        (next[name] ??= []).push(validationMessage(issue, name, messages));
      }
      setErrors(next);
      setAttempt((n) => n + 1);
      return;
    }

    inFlight.current = true;
    setErrors({});
    setFormError(null);
    setSubmitting(true);
    try {
      const shop = await bffFetch<ShopManagement>("/api/bff/v1/shops", {
        method: "POST",
        body: {
          ...parsed.data,
          description: parsed.data.description || null,
          postalCode: parsed.data.postalCode || null,
        },
      });
      onCreated(shop);
      form.reset();
      await queryClient.invalidateQueries({ queryKey: sellerKeys.shops });
    } catch (error) {
      if (error instanceof ApiError && Object.keys(error.fieldErrors).length > 0) {
        setErrors(localizeFieldErrors<ProfileField>(error.fieldErrors, t.common.invalidValue));
        setAttempt((n) => n + 1);
      } else {
        setFormError(errorMessage(error, t));
        // A refused application (409 pending / 429 limit) may mean the list on the page is out of date: reload it.
        if (error instanceof ApiError && (error.kind === "conflict" || error.kind === "rate_limited")) {
          void queryClient.invalidateQueries({ queryKey: sellerKeys.shops });
        }
      }
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  }

  const field = (name: ProfileField) => ({ name, errors: errors[name] });
  return (
    <Card>
      <h2 className="text-xl font-semibold">{t.seller.applyTitle}</h2>
      <p className="mb-1 text-sm text-ink-600">{t.seller.applyDescription}</p>
      <p className="mb-1 text-sm text-ink-600">{t.seller.applyProcess}</p>
      <p className="mb-4 text-sm text-ink-600">{t.seller.applyLimitNote}</p>
      {formError ? (
        <div ref={errorBox} tabIndex={-1} className="mb-4 outline-none">
          <Alert tone="error">{formError}</Alert>
        </div>
      ) : null}
      <form
        ref={formRef}
        onSubmit={onSubmit}
        noValidate
        aria-busy={submitting}
        className="grid gap-4 sm:grid-cols-2"
      >
        <TextField label={t.seller.name} required maxLength={100} {...field("name")} />
        <TextField label={t.seller.contactEmail} type="email" required {...field("contactEmail")} />
        <div className="sm:col-span-2">
          <TextAreaField label={t.seller.description} maxLength={2000} {...field("description")} />
        </div>
        <TextField label={t.seller.contactPhone} type="tel" required {...field("contactPhone")} />
        <TextField label={t.seller.addressLine} required {...field("addressLine")} />
        <TextField label={t.seller.district} required {...field("district")} />
        <TextField label={t.seller.city} required {...field("city")} />
        <TextField label={t.seller.postalCode} {...field("postalCode")} />
        <div className="sm:col-span-2">
          <Button type="submit" loading={submitting}>
            {t.seller.applySubmit}
          </Button>
        </div>
      </form>
    </Card>
  );
}
