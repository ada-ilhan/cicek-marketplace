import { ApiError } from "@cicek/api-client";
import { describe, expect, it } from "vitest";
import { errorMessage } from "@/features/cart/api";
import { getMessages, locales } from "@/lib/i18n/messages";

function problem(status: number, code: string): ApiError {
  const kinds: Record<number, ApiError["kind"]> = {
    409: "conflict",
    429: "rate_limited",
    503: "unavailable",
  };
  return new ApiError({ kind: kinds[status] ?? "server", status, message: "problem", code });
}

describe("shop application error feedback", () => {
  const cases = [
    ["shop.application_pending", 409],
    ["shop.application_limit_reached", 429],
    ["rate_limited", 429],
    ["service.busy", 503],
    ["shop.reinstate_pending_conflict", 409],
  ] as const;

  it.each(locales)("shows five distinct, specific messages in %s", (locale) => {
    const t = getMessages(locale).market;
    const texts = cases.map(([code, status]) => errorMessage(problem(status, code), t));

    expect(new Set(texts).size).toBe(cases.length);
    for (const text of texts) {
      expect(text).not.toBe(t.common.genericError);
      expect(text).not.toBe(t.common.loadError);
    }
  });

  it.each(locales)("does not expose the technical code or server message in %s", (locale) => {
    const t = getMessages(locale).market;

    for (const [code, status] of cases) {
      const text = errorMessage(problem(status, code), t);
      expect(text).not.toContain(code);
      expect(text).not.toContain("problem");
    }
  });

  it.each(locales)("explains a rate limit that carries no problem code (%s)", (locale) => {
    const t = getMessages(locale).market;
    const bare = new ApiError({ kind: "rate_limited", status: 429, message: "x" });

    expect(errorMessage(bare, t)).toBe(t.common.rateLimited);
  });

  it("keeps the generic message for an unknown conflict", () => {
    const t = getMessages("en").market;

    expect(errorMessage(problem(409, "something.else"), t)).toBe(t.common.genericError);
  });

  it("uses different wording for the pending rule and the rolling limit", () => {
    const t = getMessages("en").market;

    expect(t.common.shopApplicationPending).not.toBe(t.common.shopApplicationLimit);
    expect(t.common.shopApplicationLimit).toMatch(/24 hours/);
  });

  it.each(locales)(
    "names the 24 hour window in the limit message and not in the pending message (%s)",
    (locale) => {
      const { common } = getMessages(locale).market;

      expect(common.shopApplicationLimit).toMatch(/24/);
      expect(common.shopApplicationPending).not.toMatch(/24/);
      expect(common.shopApplicationLimit).not.toBe(common.rateLimited);
    },
  );
});
