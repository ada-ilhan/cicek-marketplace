// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isAdmitted, isUserAdmitted } from "./portal-admission";
import type { Portal } from "./server-config";

const ROLES = ["Customer", "FloristOwner", "FloristStaff", "Support", "Finance", "Administrator"] as const;
const ORDINARY = ["Customer", "FloristOwner", "FloristStaff"];
const BACKOFFICE = ["Support", "Finance", "Administrator"];

/** Every subset of the six roles, the empty one included. */
const SUBSETS: string[][] = Array.from({ length: 1 << ROLES.length }, (_, mask) =>
  ROLES.filter((_, index) => mask & (1 << index)),
);

const has = (roles: string[], names: string[]) => roles.some((role) => names.includes(role));

describe("portal admission matrix", () => {
  it("covers all 64 role combinations", () => {
    expect(SUBSETS).toHaveLength(64);
  });

  // The expected answer is written out separately from the implementation, once per portal.
  const expected: Record<Portal, (roles: string[]) => boolean> = {
    customer: (roles) => has(roles, ORDINARY) && !has(roles, BACKOFFICE),
    seller: (roles) => has(roles, ORDINARY) && !has(roles, BACKOFFICE),
    admin: (roles) => roles.includes("Administrator") || roles.includes("Support"),
  };

  for (const portal of ["customer", "seller", "admin"] as const) {
    it.each(SUBSETS.map((roles) => [roles.join("+") || "(no roles)", roles] as const))(
      `${portal} portal, roles %s`,
      (_label, roles) => {
        expect(isAdmitted(portal, roles)).toBe(expected[portal](roles));
      },
    );
  }

  it("admits the named single roles as the policy states", () => {
    const admitted = (portal: Portal, role: string) => isAdmitted(portal, [role]);
    expect(admitted("customer", "Customer")).toBe(true);
    expect(admitted("customer", "FloristOwner")).toBe(true);
    expect(admitted("customer", "FloristStaff")).toBe(true);
    expect(admitted("seller", "Customer")).toBe(true); // any eligible identity may enter seller onboarding
    expect(admitted("admin", "Administrator")).toBe(true);
    expect(admitted("admin", "Support")).toBe(true);
    expect(admitted("admin", "Finance")).toBe(false); // no approved Finance workflow
    expect(admitted("admin", "Customer")).toBe(false);
    expect(admitted("admin", "FloristOwner")).toBe(false);
    for (const role of BACKOFFICE) {
      expect(admitted("customer", role), role).toBe(false);
      expect(admitted("seller", role), role).toBe(false);
    }
  });

  it("keeps conflicting identities out of customer and seller, and judges them by their backoffice roles at admin", () => {
    expect(isAdmitted("customer", ["Customer", "Administrator"])).toBe(false);
    expect(isAdmitted("seller", ["FloristOwner", "Support"])).toBe(false);
    expect(isAdmitted("admin", ["Customer", "Administrator"])).toBe(true);
    expect(isAdmitted("admin", ["Finance", "Support"])).toBe(true);
    expect(isAdmitted("admin", ["Customer", "Finance"])).toBe(false);
  });

  it("matches role names exactly and denies unknown, empty or differently cased roles", () => {
    for (const portal of ["customer", "seller", "admin"] as const) {
      expect(isAdmitted(portal, []), `${portal} empty`).toBe(false);
      expect(isAdmitted(portal, ["Wizard"]), `${portal} unknown`).toBe(false);
      expect(
        isAdmitted(portal, ["customer", "administrator", "support", "ADMINISTRATOR"]),
        `${portal} case`,
      ).toBe(false);
      expect(isAdmitted(portal, [" Customer", "Customer "]), `${portal} padding`).toBe(false);
    }
    // An unknown role next to an ordinary one changes nothing; next to nothing else it admits nothing.
    expect(isAdmitted("customer", ["Wizard", "Customer"])).toBe(true);
    expect(isAdmitted("admin", ["Wizard", "Customer"])).toBe(false);
  });

  it("denies an unrecognised portal value, including the removed combined mode", () => {
    expect(isAdmitted("elsewhere" as Portal, ["Administrator", "Customer"])).toBe(false);
    expect(isAdmitted("all" as Portal, ["Administrator", "Customer"])).toBe(false);
    expect(isAdmitted("all" as Portal, [])).toBe(false);
  });
});

/**
 * The matrix the backend executes too (xUnit, `PortalAdmissionTests`): contracts/portal-admission.fixture.json, written out by
 * hand from the approved policy. The two suites read the same file independently, so a change to either implementation that
 * the other does not follow fails one of them.
 */
describe("shared admission fixture", () => {
  interface Entry {
    roles: string[];
    customer: boolean;
    seller: boolean;
    admin: boolean;
  }
  const fixture = JSON.parse(
    readFileSync(new URL("../../../../../contracts/portal-admission.fixture.json", import.meta.url), "utf8"),
  ) as { roleNames: string[]; portals: string[]; subsets: Entry[]; edgeCases: Entry[] };

  it("names the same six roles and three portals, and lists every one of the 64 subsets once", () => {
    expect([...fixture.roleNames].sort()).toEqual([...ROLES].sort());
    expect([...fixture.portals].sort()).toEqual(["admin", "customer", "seller"]);
    expect(fixture.subsets).toHaveLength(64);
    // Every role of every subset is one of the six real names, so a misspelt role cannot leave a real subset untested.
    for (const entry of fixture.subsets)
      for (const role of entry.roles) expect(fixture.roleNames).toContain(role);
    expect(new Set(fixture.subsets.map((entry) => [...entry.roles].sort().join("|"))).size).toBe(64);
    expect(fixture.edgeCases.length).toBeGreaterThan(0);
  });

  it("is honoured by isAdmitted for every subset and edge case at every portal (192 + edge cases)", () => {
    for (const entry of [...fixture.subsets, ...fixture.edgeCases]) {
      for (const portal of ["customer", "seller", "admin"] as const) {
        expect(isAdmitted(portal, entry.roles), `${portal} with [${entry.roles.join(", ")}]`).toBe(
          entry[portal],
        );
      }
    }
  });

  it("states the Finance rules: alone denied everywhere, beside Administrator or Support admitted at admin only", () => {
    const find = (roles: string[]) =>
      fixture.subsets.find((entry) => [...entry.roles].sort().join("|") === [...roles].sort().join("|"))!;
    expect(find(["Finance"])).toMatchObject({ customer: false, seller: false, admin: false });
    expect(find(["Administrator", "Finance"])).toMatchObject({ customer: false, seller: false, admin: true });
    expect(find(["Support", "Finance"])).toMatchObject({ customer: false, seller: false, admin: true });
    expect(find(["Customer", "Finance"])).toMatchObject({ customer: false, seller: false, admin: false });
  });
});

describe("isUserAdmitted", () => {
  it("judges the roles of an API user object", () => {
    expect(isUserAdmitted("customer", { roles: ["Customer"] })).toBe(true);
    expect(isUserAdmitted("customer", { roles: ["Administrator"] })).toBe(false);
    expect(isUserAdmitted("admin", { id: "u", roles: ["Support"], permissions: [] })).toBe(true);
  });

  it.each([
    undefined,
    null,
    "Customer",
    7,
    [],
    {},
    { roles: "Customer" },
    { roles: [1] },
    { roles: ["Customer", null] },
  ])("admits nothing from the unreadable user %j, in any portal", (value) => {
    for (const portal of ["customer", "seller", "admin"] as const) {
      expect(isUserAdmitted(portal, value), portal).toBe(false);
    }
  });
});
