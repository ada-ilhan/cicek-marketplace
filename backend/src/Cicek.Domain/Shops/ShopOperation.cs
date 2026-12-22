namespace Cicek.Domain.Shops;

/// <summary>
/// Classes of shop-scoped work whose eligibility depends on the shop's lifecycle status. Membership and role permissions
/// (<see cref="ShopPermission"/>) say who may act; the status says whether the shop may be operated at all right now.
/// Reads are not listed: a member may always read their own shop, its catalogue and its orders.
/// </summary>
public enum ShopOperation
{
    /// <summary>Editing the application or profile, and resubmitting a rejected application (onboarding).</summary>
    ManageProfile,

    /// <summary>Uploading images (the shop logo and profile images are part of onboarding).</summary>
    ManageMedia,

    /// <summary>Creating, changing, publishing or withdrawing products and their stock.</summary>
    ManageCatalog,

    /// <summary>Moving existing customer orders through the shop-side workflow (accept, prepare, ready, deliver, reject).</summary>
    FulfilOrders,
}

/// <summary>
/// The single status-to-operation rule for shop-scoped writes. A new <see cref="ShopStatus"/> or <see cref="ShopOperation"/>
/// must be decided here: the unit tests enumerate every combination.
/// </summary>
public static class ShopOperationPolicy
{
    public static bool Allows(ShopStatus status, ShopOperation operation) => operation switch
    {
        // Onboarding and profile care: allowed until an administrator blocks the shop.
        ShopOperation.ManageProfile or ShopOperation.ManageMedia =>
            status is ShopStatus.PendingApproval or ShopStatus.Rejected or ShopStatus.Active or ShopStatus.Inactive,

        // Selling work needs an approved shop; Inactive is the owner's own temporary closure and keeps catalogue upkeep.
        ShopOperation.ManageCatalog => status is ShopStatus.Active or ShopStatus.Inactive,

        // Orders only exist for shops that were approved. A suspended shop performs no seller-side order transition at all
        // (owner decision): existing orders stay as they are and visible to their customers, and administrators resolve them
        // (cancel / record payment) through their own, unchanged workflow.
        ShopOperation.FulfilOrders => status is ShopStatus.Active or ShopStatus.Inactive,

        _ => false,
    };
}
