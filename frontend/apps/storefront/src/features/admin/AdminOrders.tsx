"use client";

import { ApiError, type OrderDetail } from "@cicek/api-client";
import {
  Alert,
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  PageHeader,
  Spinner,
  TextField,
} from "@cicek/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useState, type FormEvent } from "react";
import { errorMessage } from "@/features/cart/api";
import { OrderDetailPanel, OrderList } from "@/features/orders/OrderComponents";
import { bffFetch } from "@/lib/bff-client";
import { format } from "@/lib/format";
import { sessionBoundWrites } from "@/lib/query-client";
import { useI18n } from "@/lib/i18n/I18nProvider";
import { useSingleFlight } from "@/lib/use-single-flight";
import { adminKeys } from "./api";
import { useAdminCan } from "./AdminPermissions";
import { adminPermissions } from "./permissions";

export function AdminOrderList() {
  const { messages } = useI18n();
  const t = messages.admin.orders;
  return (
    <div className="flex flex-col gap-4">
      <PageHeader title={t.title} className="mb-0" />
      <OrderList
        endpoint="/api/bff/v1/admin/orders"
        detailHref={(orderNumber) => `/admin/orders/${orderNumber}`}
        emptyTitle={t.none}
        emptyDescription=""
      />
    </div>
  );
}

/** Keyed by order: a payment reference, a cancellation reason or a result of one order never carries over to another. */
export function AdminOrderDetail({ orderNumber }: { orderNumber: string }) {
  return <AdminOrderDetailView key={orderNumber} orderNumber={orderNumber} />;
}

type Outcome = "paid" | "cancelled";

/**
 * Administrator order view with the two interventions the domain allows: record a manual payment (clearly labelled: no
 * money is taken) and cancel. Both are audited on the server. The offered buttons are the server's `availableActions`
 * (which are empty for a read-only role such as Support) and are additionally limited to the caller's own permission.
 */
function AdminOrderDetailView({ orderNumber }: { orderNumber: string }) {
  const { messages } = useI18n();
  const t = messages.admin.orders;
  const queryClient = useQueryClient();
  const canManage = useAdminCan(adminPermissions.ordersManage);
  const path = `/api/bff/v1/admin/orders/${encodeURIComponent(orderNumber)}`;
  const queryKey = ["admin", "order", orderNumber];
  const order = useQuery({ queryKey, queryFn: () => bffFetch<OrderDetail>(path) });
  const [reference, setReference] = useState("");
  const [referenceError, setReferenceError] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [stale, setStale] = useState(false);
  // One guard for both interventions: the order can only take one of them at a time.
  const guard = useSingleFlight();

  const session = sessionBoundWrites(queryClient);
  const onSuccess =
    (kind: Outcome) => async (updated: OrderDetail, _variables: unknown, startedIn: number | undefined) => {
      session.writeAnswer(startedIn, queryKey, updated);
      setCancelling(false);
      setStale(false);
      setOutcome(kind);
      await queryClient.invalidateQueries({ queryKey: ["orders"] });
      await queryClient.invalidateQueries({ queryKey: adminKeys.overview });
      await queryClient.invalidateQueries({ queryKey: ["admin", "recent-orders"] });
    };
  // A refused intervention is never shown as done: load the order as the server now holds it.
  const onError = () => void queryClient.invalidateQueries({ queryKey });
  const pay = useMutation({
    networkMode: "always", // a consequential action fails at once when offline; it is never queued to fire later
    mutationFn: (paymentReference: string) =>
      bffFetch<OrderDetail>(`${path}/record-payment`, {
        method: "POST",
        body: { reference: paymentReference },
      }),
    onMutate: session.onMutate,
    onSuccess: onSuccess("paid"),
    onError,
    onSettled: guard.release,
  });
  const cancel = useMutation({
    networkMode: "always", // a consequential action fails at once when offline; it is never queued to fire later
    mutationFn: (reason: string) =>
      bffFetch<OrderDetail>(`${path}/cancel`, { method: "POST", body: { reason } }),
    onMutate: session.onMutate,
    onSuccess: onSuccess("cancelled"),
    onError,
    onSettled: guard.release,
  });

  if (order.isPending) {
    return (
      <Card className="flex justify-center py-16">
        <Spinner label={messages.market.common.loading} />
      </Card>
    );
  }

  // A failed background reload keeps the page (and what was typed); only a missing record or no data at all replaces it.
  const missing = order.error instanceof ApiError && order.error.kind === "not_found";
  if (order.isError && (missing || order.data === undefined)) {
    return missing ? (
      <EmptyState title={messages.market.orders.notFoundTitle} />
    ) : (
      <ErrorState
        title={messages.market.common.loadError}
        onRetry={() => void order.refetch()}
        retryLabel={messages.market.common.retry}
      />
    );
  }

  const actions = canManage ? order.data.availableActions : [];
  // The reloaded order no longer offers cancelling: close the dialog for good and say the order changed.
  if (cancelling && !actions.includes("cancel")) {
    setCancelling(false);
    setStale(true);
  }

  const onPay = (event: FormEvent) => {
    event.preventDefault();
    setOutcome(null);
    setStale(false);
    const value = reference.trim();
    if (!value) {
      setReferenceError(messages.market.checkout.errors.required);
      return;
    }

    setReferenceError(null);
    guard.run(() => pay.mutate(value));
  };

  return (
    <div className="flex flex-col gap-4">
      <Link href="/admin/orders" className="text-sm font-medium text-brand-700 hover:underline">
        ← {t.title}
      </Link>
      <OrderDetailPanel
        order={order.data}
        earningsLabel={t.shopEarnings}
        actions={
          <Card className="flex flex-col gap-4">
            {outcome ? (
              <Alert tone="success">{outcome === "paid" ? t.donePaid : t.doneCancelled}</Alert>
            ) : null}
            {stale ? <Alert tone="info">{messages.market.common.stateChanged}</Alert> : null}
            {pay.isError && !stale ? (
              <Alert tone="error">{errorMessage(pay.error, messages.market)}</Alert>
            ) : null}
            {actions.includes("record-payment") ? (
              <form onSubmit={onPay} noValidate className="flex flex-col gap-3">
                <Alert tone="info" title={t.recordPayment}>
                  {t.paymentWarning}
                </Alert>
                <div className="flex flex-wrap items-end gap-3">
                  <div className="min-w-0 flex-1 basis-64">
                    <TextField
                      label={t.paymentReference}
                      value={reference}
                      onChange={(e) => setReference(e.target.value)}
                      maxLength={100}
                      required
                      errors={referenceError ? [referenceError] : undefined}
                    />
                  </div>
                  <Button type="submit" loading={pay.isPending}>
                    {t.recordPayment}
                  </Button>
                </div>
              </form>
            ) : null}
            {actions.includes("cancel") ? (
              <div>
                <Button
                  variant="secondary"
                  onClick={() => {
                    cancel.reset();
                    setOutcome(null);
                    setStale(false);
                    setCancelling(true);
                  }}
                >
                  {t.cancelOrder}
                </Button>
              </div>
            ) : null}
            {!canManage ? <p className="text-sm text-ink-600">{t.readOnlyNote}</p> : null}
            {canManage && actions.length === 0 ? (
              <p className="text-sm text-ink-600">{t.customerNote}</p>
            ) : null}
          </Card>
        }
      />
      <ConfirmDialog
        open={cancelling}
        title={t.cancelOrder}
        confirmLabel={messages.admin.confirm.confirm}
        cancelLabel={messages.admin.confirm.cancel}
        reason={{ label: t.cancelReason, requiredMessage: messages.admin.confirm.reasonRequired }}
        confirmVariant="secondary"
        busy={cancel.isPending}
        error={cancel.isError && cancelling ? errorMessage(cancel.error, messages.market) : null}
        onCancel={() => setCancelling(false)}
        onConfirm={(reason) => guard.run(() => cancel.mutate(reason))}
      >
        <p className="mb-2 break-all font-medium text-ink-900">
          {format(messages.admin.confirm.orderLabel, { number: order.data.orderNumber })}
        </p>
        <p>{t.cancelBody}</p>
      </ConfirmDialog>
    </div>
  );
}
