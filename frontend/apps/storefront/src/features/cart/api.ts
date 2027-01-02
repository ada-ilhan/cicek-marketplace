import { ApiError, type Cart, type CheckoutRequest, type CheckoutResult } from "@cicek/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { bffFetch } from "@/lib/bff-client";
import { sessionBoundWrites } from "@/lib/query-client";
import type { Messages } from "@/lib/i18n/messages";

export const cartKey = ["cart"] as const;

export const cartApi = {
  get: () => bffFetch<Cart>("/api/bff/v1/cart"),
  setItem: (productId: string, quantity: number) =>
    bffFetch<Cart>(`/api/bff/v1/cart/items/${encodeURIComponent(productId)}`, {
      method: "PUT",
      body: { quantity },
    }),
  removeItem: (productId: string) =>
    bffFetch<Cart>(`/api/bff/v1/cart/items/${encodeURIComponent(productId)}`, { method: "DELETE" }),
  checkout: (request: CheckoutRequest, idempotencyKey: string) =>
    bffFetch<CheckoutResult>("/api/bff/v1/checkout", {
      method: "POST",
      body: request,
      headers: { "Idempotency-Key": idempotencyKey },
    }),
};

export function useCart() {
  return useQuery({ queryKey: cartKey, queryFn: cartApi.get });
}

/** Cart mutations return the re-priced cart from the server, which replaces the cached one. */
export function useCartMutation<TArgs>(mutate: (args: TArgs) => Promise<Cart>) {
  const session = sessionBoundWrites(useQueryClient());
  return useMutation({
    mutationFn: mutate,
    onMutate: session.onMutate,
    onSuccess: (cart, _args, startedIn) => session.writeAnswer(startedIn, cartKey, cart),
  });
}

/** Maps API error codes to localized messages; anything unknown gets a generic message (never raw server text). */
export function errorMessage(error: unknown, t: Messages["market"]): string {
  if (!(error instanceof ApiError)) return t.common.genericError;
  switch (error.code) {
    case "cart.insufficient_stock":
    case "checkout.insufficient_stock":
      return t.checkout.errors.insufficientStock;
    case "cart.product_unavailable":
      return t.cart.issues.ProductUnavailable;
    case "checkout.price_changed":
      return t.checkout.errors.priceChanged;
    case "checkout.items_unavailable":
      return t.checkout.errors.itemsUnavailable;
    case "checkout.cart_changed":
      return t.checkout.errors.cartChanged;
    case "checkout.cart_empty":
      return t.checkout.errors.cartEmpty;
    case "checkout.invalid_delivery_date":
      return t.checkout.errors.invalidDeliveryDate;
    case "conflict.concurrent_update":
      return t.common.conflict;
    // The shop or the order is no longer in the state the page showed (changed by someone else, another tab, an administrator).
    case "order.invalid_transition":
    case "shop.not_active":
    case "shop.not_inactive":
    case "shop.not_rejected":
    case "shop.not_pending":
    case "shop.not_suspended":
    case "shop.already_suspended":
    case "order.cancel_not_allowed":
      return t.common.stateChanged;
    case "category.exists":
      return t.common.categoryExists;
    case "category.too_deep":
      return t.common.categoryTooDeep;
    case "shop.operation_not_allowed":
      return t.common.shopOperationNotAllowed;
    case "product.invalid_price":
      return t.seller.invalidPrice;
    case "product.invalid_stock":
      return t.seller.invalidStock;
    case "shop.application_pending":
      return t.common.shopApplicationPending;
    case "shop.application_limit_reached":
      return t.common.shopApplicationLimit;
    case "shop.reinstate_pending_conflict":
      return t.common.shopReinstateConflict;
    case "rate_limited":
      return t.common.rateLimited;
    case "service.busy":
      return t.common.busy;
    case "media.invalid_reference":
      return t.media.errors.invalidReference;
    case "media.unsupported_type":
      return t.media.errors.unsupportedType;
    case "media.too_large":
      return t.media.errors.tooLarge;
    case "media.limit_reached":
      return t.media.errors.limitReached;
    case "media.storage_not_configured":
      return t.media.errors.storageUnavailable;
    default:
      break;
  }

  if (error.kind === "unauthorized") return t.common.signInRequired;
  if (error.kind === "rate_limited") return t.common.rateLimited;
  if (error.kind === "unavailable" || error.kind === "network") return t.common.loadError;
  return t.common.genericError;
}
