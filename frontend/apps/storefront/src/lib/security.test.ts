import {
  isPlainPathSegment,
  isSameOriginRequest,
  isWellFormedApiPath,
  safeRedirectPath,
  toUpstreamApiPath,
} from "./security";

const origin = "https://shop.example.com";

describe("isSameOriginRequest", () => {
  it("allows safe methods regardless of origin", () => {
    expect(isSameOriginRequest("GET", new Headers({ origin: "https://evil.example" }), origin)).toBe(true);
  });

  it("allows mutations from the app origin", () => {
    expect(isSameOriginRequest("POST", new Headers({ origin }), origin)).toBe(true);
  });

  it("rejects cross-site mutations", () => {
    expect(isSameOriginRequest("POST", new Headers({ origin: "https://evil.example" }), origin)).toBe(false);
    expect(isSameOriginRequest("DELETE", new Headers({ "sec-fetch-site": "cross-site" }), origin)).toBe(
      false,
    );
  });

  it("falls back to Sec-Fetch-Site when Origin is absent", () => {
    expect(isSameOriginRequest("POST", new Headers({ "sec-fetch-site": "same-origin" }), origin)).toBe(true);
    expect(isSameOriginRequest("POST", new Headers(), origin)).toBe(false);
  });
});

describe("toUpstreamApiPath", () => {
  it("maps versioned resources", () => {
    expect(toUpstreamApiPath(["v1", "me"])).toBe("/api/v1/me");
    expect(toUpstreamApiPath(["v1", "admin", "system", "status"])).toBe("/api/v1/admin/system/status");
  });

  it.each([
    [["v1", "..", "health"]],
    [["v1", "."]],
    [["v2", "me"]],
    [["v1"]],
    [["v1", "auth", "login"]],
    [["v1", "me%2F..%2Fadmin"]],
    [["v1", "http:", "evil.example"]],
  ])("rejects %j", (segments) => {
    expect(toUpstreamApiPath(segments)).toBeNull();
  });
});

describe("isWellFormedApiPath (the single shape check behind the BFF)", () => {
  it("agrees with toUpstreamApiPath on every input", () => {
    for (const segments of [
      ["v1", "me"],
      ["v1", "admin", "system", "status"],
      ["v1", "..", "health"],
      ["v1", "."],
      ["v2", "me"],
      ["v1"],
      [],
      ["v1", "auth", "login"],
      ["v1", "me%2F..%2Fadmin"],
      ["v1", "", "me"],
      ["v1", "me", ""],
      ["v1", "a\\b"],
    ]) {
      expect(isWellFormedApiPath(segments), segments.join("/")).toBe(toUpstreamApiPath(segments) !== null);
    }
  });

  it("accepts only plain unreserved segments", () => {
    for (const ok of ["me", "CK-2026.01_x~", "3f2b8c1e-5d4a-4f6b-9a7c-1e2d3c4b5a69"]) {
      expect(isPlainPathSegment(ok), ok).toBe(true);
    }
    for (const bad of ["", ".", "..", "a/b", "a\\b", "%2e", "a b", "a;b", "a?b", "a#b", "a\nb", "é", "ａ"]) {
      expect(isPlainPathSegment(bad), JSON.stringify(bad)).toBe(false);
    }
  });
});

describe("safeRedirectPath", () => {
  it.each([
    "/account",
    "/account?tab=orders",
    "/account/orders/CS261014-ABC123",
    "/products/0f8fad5b-d9cb-469f-a165-70867728950e",
    "/seller/shops/42/orders?status=Paid#top",
    "/products?q=g%C3%BCl&back=%2Fshops",
    "/",
  ])("keeps the internal destination %j", (input) => {
    expect(safeRedirectPath(input)).toBe(input);
  });

  it.each([
    [null],
    [undefined],
    [""],
    ["account"],
    ["https://evil.example"],
    ["javascript:alert(1)"],
    ["//evil.example"],
    ["/\\evil.example"],
    [" //evil.example"],
    ["/account\\..\\x"],
    // The URL parser drops tabs and line breaks, so these are protocol-relative after parsing.
    ["/\t/evil.example"],
    ["/\n/evil.example"],
    ["/\r/evil.example"],
    ["\t//evil.example"],
    ["/a\u0000b"],
    ["/a\u007fb"],
    // Dot segments that normalise into a path starting with two slashes.
    ["/..//evil.example"],
    ["/.//evil.example"],
    ["/%2e%2e//evil.example"],
    // Encoded separators and control characters in the path are ambiguous.
    ["/%2F%2Fevil.example"],
    ["/%5Cevil.example"],
    ["/%09/evil.example"],
  ])("falls back for %j", (input) => {
    expect(safeRedirectPath(input)).toBe("/account");
  });

  it("only ever returns a destination on the application origin, however the input is assembled", () => {
    const pieces = [
      "/",
      "\\",
      "\t",
      "\n",
      "\r",
      " ",
      ".",
      "..",
      "%2f",
      "%2e",
      "@",
      ":",
      "?",
      "#",
      "evil.example",
    ];
    for (const first of pieces) {
      for (const second of pieces) {
        for (const third of pieces) {
          const result = safeRedirectPath(`/${first}${second}${third}evil.example`);
          expect(new URL(result, origin).origin).toBe(origin);
          expect(result.startsWith("//")).toBe(false);
        }
      }
    }
  });

  it("uses the supplied fallback", () => {
    expect(safeRedirectPath("//evil.example", "/seller")).toBe("/seller");
  });
});
