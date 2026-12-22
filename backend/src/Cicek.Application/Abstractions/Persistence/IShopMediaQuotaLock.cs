namespace Cicek.Application.Abstractions.Persistence;

/// <summary>
/// Serialises the "count the shop's images, then add one" step of concurrent uploads for one shop. The shared shop lock cannot
/// do this (shared holders do not exclude each other), and the shop row must never be updated by a seller transaction, so this
/// is a separate per-shop lock that is held until the caller's transaction ends. It is taken after the shop status lock and
/// nothing is ever acquired after it except plain row reads and inserts, so it cannot take part in a deadlock cycle.
/// </summary>
public interface IShopMediaQuotaLock
{
    /// <summary>Waits for (and then holds) the shop's media quota lock. Requires an open transaction.</summary>
    Task LockAsync(Guid shopId, CancellationToken cancellationToken);
}
