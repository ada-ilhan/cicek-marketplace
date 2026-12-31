import {
  hasPendingApplication,
  rolePermits,
  shopCapabilities,
  shopOperationAllowed,
  sortByAttention,
  type ShopOperation,
  type ShopStatus,
} from "./shop-policy";

const STATUSES: ShopStatus[] = ["PendingApproval", "Rejected", "Active", "Inactive", "Suspended"];

/** The approved operation matrix (M0): which operations each status allows. */
const MATRIX: Record<ShopStatus, Record<ShopOperation, boolean>> = {
  PendingApproval: { manageProfile: true, manageMedia: true, manageCatalog: false, fulfilOrders: false },
  Rejected: { manageProfile: true, manageMedia: true, manageCatalog: false, fulfilOrders: false },
  Active: { manageProfile: true, manageMedia: true, manageCatalog: true, fulfilOrders: true },
  Inactive: { manageProfile: true, manageMedia: true, manageCatalog: true, fulfilOrders: true },
  Suspended: { manageProfile: false, manageMedia: false, manageCatalog: false, fulfilOrders: false },
};

describe("shop operation policy (mirror of the backend rule)", () => {
  it.each(STATUSES)("%s allows exactly the approved operations", (status) => {
    for (const operation of Object.keys(MATRIX[status]) as ShopOperation[]) {
      expect(shopOperationAllowed(status, operation), `${status} ${operation}`).toBe(
        MATRIX[status][operation],
      );
    }
  });

  it("gives staff the catalogue and orders but never the profile, and nobody else anything", () => {
    expect(rolePermits("Owner", "manageProfile")).toBe(true);
    expect(rolePermits("Staff", "manageProfile")).toBe(false);
    for (const permission of ["viewShop", "manageCatalog", "manageOrders"] as const) {
      expect(rolePermits("Owner", permission)).toBe(true);
      expect(rolePermits("Staff", permission)).toBe(true);
      expect(rolePermits(null, permission)).toBe(false);
    }
  });
});

describe("shop capabilities combine the role and the status", () => {
  it.each(STATUSES)("owner of a %s shop", (status) => {
    const c = shopCapabilities({ status, myRole: "Owner" });
    expect(c.editProfile).toBe(MATRIX[status].manageProfile);
    expect(c.manageCatalog).toBe(MATRIX[status].manageCatalog);
    expect(c.fulfilOrders).toBe(MATRIX[status].fulfilOrders);
    expect(c.resubmit).toBe(status === "Rejected");
    expect(c.close).toBe(status === "Active");
    expect(c.open).toBe(status === "Inactive");
    expect(c.profileBlockedBy).toBe(MATRIX[status].manageProfile ? null : "status");
    expect(c.catalogBlockedBy).toBe(MATRIX[status].manageCatalog ? null : "status");
    expect(c.ordersBlockedBy).toBe(MATRIX[status].fulfilOrders ? null : "status");
  });

  it.each(STATUSES)("staff of a %s shop never edits the profile or changes the shop's status", (status) => {
    const c = shopCapabilities({ status, myRole: "Staff" });
    expect(c.editProfile).toBe(false);
    expect(c.profileBlockedBy).toBe("role");
    expect([c.resubmit, c.open, c.close]).toEqual([false, false, false]);
    expect(c.manageCatalog).toBe(MATRIX[status].manageCatalog);
    expect(c.fulfilOrders).toBe(MATRIX[status].fulfilOrders);
  });

  it("offers nothing to someone without membership", () => {
    const c = shopCapabilities({ status: "Active", myRole: null });
    expect(Object.values(c).filter((value) => value === true)).toEqual([]);
  });
});

describe("shop list helpers", () => {
  it("lists what needs the owner's attention first, then by name", () => {
    const shops = [
      { name: "B", status: "Active" as const },
      { name: "A", status: "Active" as const },
      { name: "C", status: "Rejected" as const },
      { name: "D", status: "PendingApproval" as const },
      { name: "E", status: "Suspended" as const },
      { name: "F", status: "Inactive" as const },
    ];
    expect(sortByAttention(shops).map((s) => s.name)).toEqual(["C", "E", "D", "F", "A", "B"]);
    expect(shops[0]!.name).toBe("B"); // the input is not reordered
  });

  it("counts only the user's own pending applications", () => {
    expect(hasPendingApplication([{ status: "PendingApproval", myRole: "Owner" }])).toBe(true);
    expect(hasPendingApplication([{ status: "PendingApproval", myRole: "Staff" }])).toBe(false);
    expect(hasPendingApplication([{ status: "Rejected", myRole: "Owner" }])).toBe(false);
    expect(hasPendingApplication([])).toBe(false);
  });
});
