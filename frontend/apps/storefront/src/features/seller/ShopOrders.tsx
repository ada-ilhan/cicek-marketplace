"use client";

import { ApiError, type OrderDetail } from "@cicek/api-client";
import { Alert, Button, Card, ConfirmDialog, EmptyState, ErrorState, Spinner } from "@cicek/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { errorMessage } from "@/features/cart/api";
import { OrderDetailPanel, OrderList } from "@/features/orders/OrderComponents";
import { bffFetch } from "@/lib/bff-client";
import { sessionBoundWrites } from "@/lib/query-client";
import { useI18n } from "@/lib/i18n/I18nProvider";
import { sellerKeys, shopPath } from "./api";
import { ShopGate, ShopNav } from "./ShopDashboard";
import { ShopRestrictionNotice } from "./ShopRestriction";
import { useFocusWhen } from "./focus";
import { shopCapabilities } from "./shop-policy";

export function ShopOrders({ shopId }: { shopId: string }) {
  const t = useI18n().messages.market.seller;
  return (
    <ShopGate shopId={shopId}>
      {(shop) => (
        <>
          <ShopNav shop={shop} />
          <div className="mb-4 empty:hidden">
            <ShopRestrictionNotice shop={shop} area="orders" />
          </div>
          <h1 className="sr-only">{t.orders}</h1>
          <OrderList
            endpoint={`${shopPath(shopId)}/orders`}
            detailHref={(orderNumber) => `/seller/shops/${shopId}/orders/${orderNumber}`}
            emptyTitle={t.noOrdersTitle}
            emptyDescription={t.noOrdersDescription}
          />
        </>
      )}
    </ShopGate>
  );
}

type ShopAction = "accept" | "reject" | "start-preparation" | "mark-ready" | "mark-delivered";
type ConfirmedAction = "accept" | "reject" | "mark-delivered";

/** Actions that cannot be taken back or commit the florist: they ask for confirmation first. */
const isConfirmed = (action: ShopAction): action is ConfirmedAction =>
  action === "accept" || action === "reject" || action === "mark-delivered";

/** Shop's view of an order: only the actions the API reports as available are offered. */
/** Keyed by shop and order: the confirmation dialog, reason, notice and mutation never carry over to another order or shop. */
export function ShopOrderDetail({ shopId, orderNumber }: { shopId: string; orderNumber: string }) {
  return <ShopOrderDetailView key={`${shopId}:${orderNumber}`} shopId={shopId} orderNumber={orderNumber} />;
}

function ShopOrderDetailView({ shopId, orderNumber }: { shopId: string; orderNumber: string }) {
  const t = useI18n().messages.market;
  const queryClient = useQueryClient();
  const path = `${shopPath(shopId)}/orders/${encodeURIComponent(orderNumber)}`;
  const queryKey = ["orders", "shop-detail", shopId, orderNumber];
  // gcTime 0: delivery details of an order are not kept in the client cache once the page is left, so a detail fetched
  // while the shop could fulfil orders is never shown again from memory after its status changed.
  const order = useQuery({ queryKey, queryFn: () => bffFetch<OrderDetail>(path), gcTime: 0 });
  const [confirming, setConfirming] = useState<ConfirmedAction | null>(null);
  // Set when the order turned out to be in another state than the page showed (another transition won the race).
  const [stale, setStale] = useState(false);
  // Synchronous guard: a double click must not send the same transition twice before the busy state is rendered.
  const inFlight = useRef(false);
  const session = sessionBoundWrites(queryClient);
  const act = useMutation({
    mutationFn: ({ action, reason }: { action: ShopAction; reason?: string }) =>
      bffFetch<OrderDetail>(`${path}/${action}`, {
        method: "POST",
        ...(action === "reject" ? { body: { reason } } : {}),
      }),
    onMutate: session.onMutate,
    onSuccess: async (updated, _action, startedIn) => {
      setConfirming(null);
      setStale(false);
      session.writeAnswer(startedIn, queryKey, updated);
      await queryClient.invalidateQueries({ queryKey: ["orders"] });
    },
    // A refused transition is never shown as done. Reload the order (and the lists) so the page shows what the server holds.
    onError: () => {
      void queryClient.invalidateQueries({ queryKey: ["orders"] });
      void queryClient.invalidateQueries({ queryKey: sellerKeys.shop(shopId) });
    },
    onSettled: () => {
      inFlight.current = false;
    },
  });
  const available = order.data?.availableActions as string[] | undefined;
  // The reloaded order no longer offers the action that was being confirmed: the dialog closes instead of leaving a button
  // that would be refused, and the page says that the order changed.
  const confirmingStale = confirming !== null && available !== undefined && !available.includes(confirming);
  // Derived reset during render (not an effect): the dialog is closed for good, so it cannot reopen by itself if a later
  // reload lists the action again.
  if (confirmingStale) {
    setConfirming(null);
    setStale(true);
  }
  const dialogAction = confirming;
  const outcome = useRef<HTMLDivElement>(null);
  useFocusWhen(outcome, stale);

  function send(action: ShopAction, reason?: string) {
    if (inFlight.current) return;
    inFlight.current = true;
    setStale(false);
    act.mutate(reason === undefined ? { action } : { action, reason });
  }

  return (
    <ShopGate shopId={shopId}>
      {(shop) => (
        <>
          <ShopNav shop={shop} />
          <div className="mb-4 empty:hidden">
            <ShopRestrictionNotice shop={shop} area="orders" />
          </div>
          {order.isPending ? (
            <Card className="flex justify-center py-16">
              <Spinner label={t.common.loading} />
            </Card>
          ) : order.isError ? (
            order.error instanceof ApiError && order.error.kind === "not_found" ? (
              <EmptyState title={t.orders.notFoundTitle} />
            ) : (
              <ErrorState
                title={t.common.loadError}
                onRetry={() => void order.refetch()}
                retryLabel={t.common.retry}
              />
            )
          ) : (
            <OrderDetailPanel
              order={order.data}
              {...(shop.myRole === "Staff" ? { earningsLabel: t.seller.shopEarnings } : {})}
              actions={
                <Card className="flex flex-col gap-3">
                  {order.data.status === "PendingPayment" ? (
                    <Alert tone="info">{t.seller.awaitingPayment}</Alert>
                  ) : null}
                  {stale ? (
                    <div ref={outcome} tabIndex={-1} className="outline-none">
                      <Alert tone="info">{t.common.stateChanged}</Alert>
                    </div>
                  ) : null}
                  {act.isError && !dialogAction && !stale ? (
                    <Alert tone="error">{errorMessage(act.error, t)}</Alert>
                  ) : null}
                  <div className="flex flex-wrap items-end gap-3">
                    {(shopCapabilities(shop).fulfilOrders
                      ? (order.data.availableActions as ShopAction[])
                      : []
                    ).map((action) => (
                      <Button
                        key={action}
                        variant={action === "reject" ? "secondary" : "primary"}
                        loading={act.isPending && act.variables?.action === action}
                        disabled={act.isPending}
                        onClick={() => (isConfirmed(action) ? setConfirming(action) : send(action))}
                      >
                        {t.seller.actions[action]}
                      </Button>
                    ))}
                  </div>
                  {dialogAction ? (
                    <ConfirmDialog
                      open
                      title={t.seller.confirm[dialogAction].title}
                      confirmLabel={t.seller.actions[dialogAction]}
                      cancelLabel={t.common.cancel}
                      confirmVariant={dialogAction === "reject" ? "secondary" : "primary"}
                      busy={act.isPending}
                      error={act.isError ? errorMessage(act.error, t) : null}
                      {...(dialogAction === "reject"
                        ? {
                            reason: {
                              label: t.seller.rejectReason,
                              requiredMessage: t.checkout.errors.required,
                            },
                          }
                        : {})}
                      onConfirm={(reason) => send(dialogAction, reason)}
                      onCancel={() => {
                        setConfirming(null);
                        act.reset();
                      }}
                    >
                      {t.seller.confirm[dialogAction].body}
                    </ConfirmDialog>
                  ) : null}
                </Card>
              }
            />
          )}
        </>
      )}
    </ShopGate>
  );
}
