using Cicek.Application.Abstractions.Identity;
using Cicek.Application.Abstractions.Persistence;
using Cicek.Domain.Identity;

namespace Cicek.Application.Auth;

internal static class RefreshFamilyRevocation
{
    /// <summary>
    /// Revokes every session of a family. A request rotating a member at the same moment makes the write conflict;
    /// the family is then re-read (so the new successor is included) and revoked again. Revocation is idempotent.
    /// </summary>
    public static async Task RevokeFamilyAsync(
        this IRefreshSessionStore sessions,
        Guid familyId,
        RefreshSessionRevocationReason reason,
        DateTimeOffset now,
        CancellationToken cancellationToken)
    {
        try
        {
            await RevokeOnceAsync();
        }
        catch (ConcurrencyConflictException)
        {
            await RevokeOnceAsync();
        }

        async Task RevokeOnceAsync()
        {
            foreach (var member in await sessions.ListUnrevokedInFamilyAsync(familyId, cancellationToken))
            {
                member.Revoke(reason, now);
            }

            await sessions.SaveChangesAsync(cancellationToken);
        }
    }
}
