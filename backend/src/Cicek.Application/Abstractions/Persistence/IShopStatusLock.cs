using Cicek.Domain.Shops;

namespace Cicek.Application.Abstractions.Persistence;

/// <summary>
/// Reads a shop's status under a shared row lock held until the caller's transaction ends, so a status check and the write
/// that depends on it cannot be interleaved with an administrator's suspension (no check-then-write window).
/// </summary>
public interface IShopStatusLock
{
    /// <summary>The shop's current status, or null when the shop does not exist. Requires an open transaction.</summary>
    Task<ShopStatus?> LockSharedAsync(Guid shopId, CancellationToken cancellationToken);
}
