using Cicek.Domain.Shops;

namespace Cicek.Domain.Tests.Marketplace;

/// <summary>The complete status-by-operation matrix: a new status or operation cannot be added without deciding it here.</summary>
public sealed class ShopOperationPolicyTests
{
    private static readonly Dictionary<(ShopStatus, ShopOperation), bool> Expected = Build();

    public static TheoryData<ShopStatus, ShopOperation> AllCombinations()
    {
        var data = new TheoryData<ShopStatus, ShopOperation>();
        foreach (var status in Enum.GetValues<ShopStatus>())
        {
            foreach (var operation in Enum.GetValues<ShopOperation>())
            {
                data.Add(status, operation);
            }
        }

        return data;
    }

    private static Dictionary<(ShopStatus, ShopOperation), bool> Build()
    {
        var matrix = new Dictionary<(ShopStatus, ShopOperation), bool>();
        void Set(ShopStatus status, bool profile, bool media, bool catalog, bool orders)
        {
            matrix[(status, ShopOperation.ManageProfile)] = profile;
            matrix[(status, ShopOperation.ManageMedia)] = media;
            matrix[(status, ShopOperation.ManageCatalog)] = catalog;
            matrix[(status, ShopOperation.FulfilOrders)] = orders;
        }

        Set(ShopStatus.PendingApproval, profile: true, media: true, catalog: false, orders: false);
        Set(ShopStatus.Rejected, profile: true, media: true, catalog: false, orders: false);
        Set(ShopStatus.Active, profile: true, media: true, catalog: true, orders: true);
        Set(ShopStatus.Inactive, profile: true, media: true, catalog: true, orders: true);
        Set(ShopStatus.Suspended, profile: false, media: false, catalog: false, orders: true); // orders: open owner decision, unchanged
        return matrix;
    }

    [Theory]
    [MemberData(nameof(AllCombinations))]
    public void The_policy_matches_the_documented_matrix(ShopStatus status, ShopOperation operation) =>
        Assert.Equal(Expected[(status, operation)], ShopOperationPolicy.Allows(status, operation));

    [Fact]
    public void Every_status_and_operation_is_decided_in_the_matrix() =>
        Assert.Equal(Enum.GetValues<ShopStatus>().Length * Enum.GetValues<ShopOperation>().Length, Expected.Count);

    [Fact]
    public void An_undefined_operation_is_never_allowed() =>
        Assert.False(ShopOperationPolicy.Allows(ShopStatus.Active, (ShopOperation)999));
}
