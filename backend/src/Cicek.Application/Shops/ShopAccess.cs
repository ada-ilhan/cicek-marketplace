using Cicek.Application.Abstractions.Persistence;
using Cicek.Domain.Shops;
using Cicek.SharedKernel.Results;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Storage;

namespace Cicek.Application.Shops;

/// <summary>
/// Store-scoped authorization: every shop-management use case loads the shop through here, so a user can
/// only act on shops they are a member of, with a role that grants the required permission, and (for writes) only while the
/// shop's status allows that kind of work (<see cref="ShopOperationPolicy"/>). Order of checks: membership (404/403) →
/// permission (403) → status (409), so a non-member never learns a shop's status.
/// </summary>
public sealed class ShopAccess(IAppDbContext db, IShopStatusLock statusLock)
{
    public static readonly Error NotFound = Error.NotFound("shop.not_found", "Shop not found.");
    public static readonly Error Forbidden = Error.Forbidden("shop.forbidden", "You do not have access to this shop.");
    public static readonly Error NotOperational = Error.Conflict("shop.operation_not_allowed", "This shop's current status does not allow this action.");

    /// <summary>Loads the shop (tracked, with members) if <paramref name="userId"/> holds <paramref name="permission"/>.</summary>
    public async Task<Result<Shop>> RequireAsync(Guid shopId, Guid userId, ShopPermission permission, CancellationToken cancellationToken)
    {
        var shop = await db.Shops.Include(s => s.Members).SingleOrDefaultAsync(s => s.Id == shopId, cancellationToken);
        if (shop is null)
        {
            return NotFound;
        }

        return shop.HasPermission(userId, permission) ? shop : Forbidden;
    }

    /// <summary>
    /// As above, and the shop's status must allow <paramref name="operation"/>. Only for writes to the shop row itself: the
    /// row-version concurrency token of the tracked shop makes a suspension that commits meanwhile fail the save.
    /// </summary>
    public async Task<Result<Shop>> RequireAsync(Guid shopId, Guid userId, ShopPermission permission, ShopOperation operation, CancellationToken cancellationToken)
    {
        var shop = await RequireAsync(shopId, userId, permission, cancellationToken);
        return shop.IsSuccess && !shop.Value.Allows(operation) ? NotOperational : shop;
    }

    /// <summary>Cheap membership check without loading the shop.</summary>
    public async Task<Result> RequireMembershipAsync(Guid shopId, Guid userId, ShopPermission permission, CancellationToken cancellationToken)
    {
        var result = await RequireMembershipWithStatusAsync(shopId, userId, permission, cancellationToken);
        return result.IsSuccess ? Result.Success() : result.Error;
    }

    /// <summary>
    /// Membership check that also requires the status to allow <paramref name="operation"/>. Not locked: use it for work that
    /// does not need to be ordered against a suspension (orders, which cannot exist for shops that were never approved) and
    /// as the early refusal before expensive work; writes that must not interleave with a suspension use
    /// <see cref="BeginOperationAsync"/>.
    /// </summary>
    public async Task<Result> RequireMembershipAsync(Guid shopId, Guid userId, ShopPermission permission, ShopOperation operation, CancellationToken cancellationToken)
    {
        var result = await RequireMembershipWithStatusAsync(shopId, userId, permission, cancellationToken);
        if (!result.IsSuccess)
        {
            return result.Error;
        }

        return ShopOperationPolicy.Allows(result.Value, operation) ? Result.Success() : NotOperational;
    }

    /// <summary>
    /// Opens a transaction whose first statement locks the shop row <c>FOR SHARE</c> and re-checks the status under that lock,
    /// then returns the scope that owns the transaction. The caller does its writes, saves and commits the scope; a suspension
    /// that commits before the lock is seen (409), one that comes later waits for the commit. The shop row is never updated by
    /// the caller (two shared holders upgrading to an update would deadlock) and the shop must not be loaded as a tracked
    /// entity before the lock.
    /// </summary>
    public async Task<Result<ShopOperationScope>> BeginOperationAsync(
        Guid shopId, Guid userId, ShopPermission permission, ShopOperation operation, CancellationToken cancellationToken)
    {
        var allowed = await RequireMembershipAsync(shopId, userId, permission, cancellationToken);
        if (!allowed.IsSuccess)
        {
            return allowed.Error;
        }

        var transaction = await db.Database.BeginTransactionAsync(cancellationToken);
        try
        {
            var status = await statusLock.LockSharedAsync(shopId, cancellationToken);
            if (status is null || !ShopOperationPolicy.Allows(status.Value, operation))
            {
                await transaction.DisposeAsync();
                return status is null ? NotFound : NotOperational;
            }

            return new ShopOperationScope(transaction);
        }
        catch
        {
            await transaction.DisposeAsync();
            throw;
        }
    }

    private async Task<Result<ShopStatus>> RequireMembershipWithStatusAsync(Guid shopId, Guid userId, ShopPermission permission, CancellationToken cancellationToken)
    {
        var membership = await (
                from m in db.ShopMembers.AsNoTracking()
                join s in db.Shops.AsNoTracking() on m.ShopId equals s.Id
                where m.ShopId == shopId && m.UserId == userId
                select new { m.Role, s.Status })
            .SingleOrDefaultAsync(cancellationToken);

        if (membership is null)
        {
            return await db.Shops.AnyAsync(s => s.Id == shopId, cancellationToken) ? Forbidden : NotFound;
        }

        return ShopRolePermissions.Allows(membership.Role, permission) ? membership.Status : Forbidden;
    }
}

/// <summary>A database transaction opened by <see cref="ShopAccess.BeginOperationAsync"/>; disposing without committing rolls it back.</summary>
public sealed class ShopOperationScope(IDbContextTransaction transaction) : IAsyncDisposable
{
    public Task CommitAsync(CancellationToken cancellationToken) => transaction.CommitAsync(cancellationToken);

    public ValueTask DisposeAsync() => transaction.DisposeAsync();
}
