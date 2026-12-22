# ADR-0011: Frontend foundation choices (Stage 2)

**Status:** Accepted

## Decision
- **One app first.** `apps/storefront` is built now. `apps/backoffice` (ADR-0008) is created in Stage 4 together with the first florist/admin screens; shared code already lives in `packages/ui` and `packages/api-client`.
- **BFF (ADR-0004) implemented in route handlers:**
  - `/api/auth/{login,register,logout}` hold tokens in HttpOnly, SameSite=Lax cookies (`__Host-` prefix when secure).
  - `/api/bff/v1/*` forwards to the API with the bearer token and refreshes transparently once per request.
  - Mutating requests require a same-origin `Origin` (or `Sec-Fetch-Site: same-origin`).
  - The proxy only forwards `v1` paths, rejects traversal and the token endpoints, and passes `X-Forwarded-For` so the API rate-limits per client.
- **Typed client:** `openapi-typescript` generates `schema.d.ts` from the API's build-time OpenAPI document; `openapi-fetch` is used server-side. CI fails if the generated types are stale.
- **Errors:** every failure becomes an `ApiError` (`kind`, `code`, `fieldErrors`, `traceId`). UI text is chosen by kind/code from localized messages, never by showing raw server text.
- **i18n:** a small typed message catalog (`tr` default, `en`) with locale from a cookie or `NEXT_PUBLIC_DEFAULT_LOCALE`. `next-intl` is deferred until locale-prefixed routing is needed; the catalog shape is compatible with it.
- **Forms:** native forms + zod (same limits as the API). `react-hook-form` is deferred until forms become complex (checkout).
- **Toolchain pinned to Node 22.11 compatibility** (installed runtime): TypeScript 5.9 (not the 7.0 native compiler), ESLint 9, Vitest 3, jsdom 26, Vite 6. Upgrading Node to ≥22.13 (or 24 LTS) unblocks ESLint 10 / Vitest 5. ESLint 9 is now marked deprecated by its maintainers, so this upgrade is recommended before Stage 4.
- **Route guards are UX only** (`src/proxy.ts`, Next 16's renamed middleware); the API authorizes every request.

## Consequences
+ Tokens never reach browser JavaScript (verified by the Playwright full-stack test).
− The BFF is an extra hop; acceptable for a marketplace storefront.

## Amendment (Stage 3)
The seller area (shop application, product and order management) is built as `/seller` routes inside `apps/storefront`. It reuses the existing BFF/session and UI instead of duplicating them in a second app. The administrator UI is still planned as `apps/backoffice` (Stage 4); until then, administrator actions are performed through the API (Swagger UI in development).

## Amendment (Stage 8.1c): signing out locally is not the same as a confirmed revocation
`POST /api/auth/logout` always clears the session cookies of this browser (once the same-origin check has passed), so the device is never left signed in. What it *answers* is separate:
- **204** – the API confirmed the revocation (2xx), or the cookie value was not a well-formed token (400), so no session can exist for it.
- **503 `session.logout_unconfirmed`** – the cookies are cleared, but the API did not confirm the revocation (network error, the 5 s upstream timeout, 429, 5xx, or any other status; 401 included, because the anonymous logout endpoint never answers it). The refresh-token family may stay valid on the server until it expires. The response carries no upstream detail.
- The browser tells the user so, once and in the user's language, without promising that signing in again would end the old session (a new sign-in starts a new session family). If the BFF itself cannot be reached or refuses the request, the cookies are still in place and the UI says the user is still signed in.
There are no automatic retries and replay detection is unchanged. A "sign out everywhere" path is not part of this stage.