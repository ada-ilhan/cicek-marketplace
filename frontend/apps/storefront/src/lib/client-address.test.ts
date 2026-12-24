// @vitest-environment node
import { beforeAll, describe, expect, it } from "vitest";
import { clientAddress } from "./client-address";

describe("clientAddress", () => {
  it("never believes the header without a trusted proxy", () => {
    expect(clientAddress("198.51.100.1", 0)).toBeNull();
  });

  it.each([
    ["198.51.100.1", 1, "198.51.100.1"],
    ["192.0.2.66, 198.51.100.1", 1, "198.51.100.1"],
    ["192.0.2.66, 198.51.100.1, 203.0.113.5", 2, "198.51.100.1"],
    ["2001:db8::1", 1, "2001:db8::1"],
  ])("reads %j with %i trusted hop(s) as %s", (header, hops, expected) => {
    expect(clientAddress(header, hops)).toBe(expected);
  });

  it.each([
    [null, 1],
    ["", 1],
    ["unknown", 1],
    ["198.51.100.1:443", 1],
    ["198.51.100.1, not-an-address", 1],
    ["198.51.100.1", 2],
  ])("reports nothing for %j with %i trusted hop(s)", (header, hops) => {
    expect(clientAddress(header, hops)).toBeNull();
  });
});

describe("upstreamHeaders", () => {
  beforeAll(() => {
    Object.assign(process.env, {
      API_BASE_URL: "http://api.invalid",
      APP_ORIGIN: "http://localhost:3000",
      PORTAL: "customer",
      CICEK_ENVIRONMENT: "development",
      TRUSTED_PROXY_HOPS: "1",
    });
  });

  it("forwards only the address appended by the trusted proxy", async () => {
    const { upstreamHeaders } = await import("./upstream");
    const request = new Request("http://localhost:3000/", {
      headers: { "x-forwarded-for": "192.0.2.66, 198.51.100.1" },
    });

    expect(upstreamHeaders(request, "abc")).toEqual({
      "X-Correlation-Id": "abc",
      "X-Forwarded-For": "198.51.100.1",
    });
  });
});
