import { describe, expect, it } from "vitest";
import { isActivePath } from "./nav";

describe("isActivePath", () => {
  it.each([
    ["/admin/shops", "/admin/shops", false, true],
    ["/admin/shops/42", "/admin/shops", false, true],
    ["/admin/shops-archive", "/admin/shops", false, false],
    ["/admin/orders", "/admin/shops", false, false],
    ["/admin", "/admin", true, true],
    ["/admin/shops", "/admin", true, false], // a section root matched exactly is not current on its children
    ["/admin/shops", "/admin", false, true],
    ["/sellerx", "/seller", false, false],
    ["/account/orders", "/account", true, false],
    ["/account", "/account", true, true],
  ])("%s for %s (exact: %s) is %s", (pathname, href, exact, expected) => {
    expect(isActivePath(pathname, href, exact)).toBe(expected);
  });
});
