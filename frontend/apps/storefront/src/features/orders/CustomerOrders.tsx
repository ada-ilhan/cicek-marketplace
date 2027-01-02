"use client";

import { ApiError, type OrderDetail } from "@cicek/api-client";
import { Alert, Button, Card, ConfirmDialog, EmptyState, ErrorState, Spinner } from "@cicek/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { errorMessage } from "@/features/cart/api";
import { bffFetch } from "@/lib/bff-client";
import { sessionBoundWrites } from "@/lib/query-client";
import { useI18n } from "@/lib/i18n/I18nProvider";
import { OrderDetailPanel, OrderList } from "./OrderComponents";

export function CustomerOrderList() {
  const t = useI18n().messages.market.orders;
  return (
    <OrderList
      endpoint="/api/bff/v1/me/orders"
      detailHref={(orderNumber) => `/account/orders/${orderNumber}`}
      emptyTitle={t.emptyTitle}
      emptyDescription={t.emptyDescription}
    />
  );
}

/** A stable callback ref (same identity every render): focuses the element once, when it appears, and never again. */
function focusWhenShown(element: HTMLElement | null) {
  element?.focus();
}

/** Customer's view of one order; offers cancellation while the API allows it. */
export function CustomerOrderDetail({ orderNumber }: { orderNumber: string }) {
  const t = useI18n().messages.market;
  const queryClient = useQueryClient();
  const path = `/api/bff/v1/me/orders/${encodeURIComponent(orderNumber)}`;
  const queryKey = ["orders", "detail", orderNumber];
  const order = useQuery({ queryKey, queryFn: () => bffFetch<OrderDetail>(path) });
  const [confirming, setConfirming] = useState(false);
  const session = sessionBoundWrites(queryClient);

  const cancel = useMutation({
    mutationFn: (reason: string) =>
      bffFetch<OrderDetail>(`${path}/cancel`, { method: "POST", body: { reason } }),
    onMutate: session.onMutate,
    onSuccess: (updated, _reason, startedIn) => {
      setConfirming(false);
      session.writeAnswer(startedIn, queryKey, updated);
      // Not awaited: the confirmation must appear with the updated order, not after the list refetch.
      void queryClient.invalidateQueries({ queryKey: ["orders"] });
    },
    // The server may have moved the order on (e.g. the florist accepted it): reload so the offered actions are the current ones.
    onError: () => void queryClient.invalidateQueries({ queryKey }),
  });

  if (order.isPending) {
    return (
      <Card className="flex justify-center py-16">
        <Spinner label={t.common.loading} />
      </Card>
    );
  }

  if (order.isError) {
    return order.error instanceof ApiError && order.error.kind === "not_found" ? (
      <EmptyState title={t.orders.notFoundTitle} />
    ) : (
      <ErrorState
        title={t.common.loadError}
        onRetry={() => void order.refetch()}
        retryLabel={t.common.retry}
      />
    );
  }

  const canCancel = order.data.availableActions.includes("cancel");

  return (
    <OrderDetailPanel
      order={order.data}
      actions={
        canCancel ? (
          <Card>
            <Button variant="secondary" onClick={() => setConfirming(true)}>
              {t.orders.cancel}
            </Button>
            {confirming ? (
              <ConfirmDialog
                open
                title={t.orders.cancelDialogTitle}
                confirmLabel={t.orders.cancelConfirm}
                cancelLabel={t.orders.keepOrder}
                confirmVariant="secondary"
                busy={cancel.isPending}
                error={cancel.isError ? errorMessage(cancel.error, t) : null}
                reason={{ label: t.orders.cancelReason, requiredMessage: t.checkout.errors.required }}
                onConfirm={(reason) => cancel.mutate(reason.trim())}
                onCancel={() => {
                  setConfirming(false);
                  cancel.reset();
                }}
              >
                {t.orders.cancelDialogBody}
              </ConfirmDialog>
            ) : null}
          </Card>
        ) : cancel.isSuccess ? (
          <div
            // The cancel button disappears with the cancellation: focus moves to the confirmation when it appears.
            ref={focusWhenShown}
            tabIndex={-1}
            className="rounded-control outline-none"
          >
            <Alert tone="success">{t.orders.cancelledNotice}</Alert>
          </div>
        ) : cancel.isError ? (
          // The refusal reloaded the order and the cancel action went away: keep the reason visible.
          <Alert tone="error">{errorMessage(cancel.error, t)}</Alert>
        ) : null
      }
    />
  );
}
