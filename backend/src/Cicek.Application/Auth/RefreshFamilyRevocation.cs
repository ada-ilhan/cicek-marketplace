using Cicek.Application.Abstractions.Identity;
using Cicek.Application.Abstractions.Persistence;
using Cicek.Domain.Identity;
using Microsoft.Extensions.Logging;

namespace Cicek.Application.Auth;

internal static class RefreshFamilyRevocation
{
    /// <summary>
    /// Total number of attempts (the first try plus the retries). Every extra attempt needs another successful rotation
    /// of the family's head inside the few milliseconds between reading and writing it, so a small bound is enough; it
    /// is deliberately not configurable and never unbounded.
    /// </summary>
    public const int MaxAttempts = 4;

    /// <summary>
    /// Revokes every session of a family. A request rotating a member at the same moment makes the write conflict;
    /// the family is then re-read (so the new successor is included) and revoked again, at most
    /// <see cref="MaxAttempts"/> times in total. Revocation is idempotent. When every attempt conflicts the last
    /// <see cref="ConcurrencyConflictException"/> is rethrown (the request is rejected, never treated as success) and a
    /// warning is logged; the family stays revocable by the next replay or sign-out. There is no grace period.
    /// </summary>
    public static async Task RevokeFamilyAsync(
        this IRefreshSessionStore sessions,
        Guid familyId,
        RefreshSessionRevocationReason reason,
        DateTimeOffset now,
        CancellationToken cancellationToken,
        ILogger? logger = null)
    {
        for (var attempt = 1; ; attempt++)
        {
            try
            {
                foreach (var member in await sessions.ListUnrevokedInFamilyAsync(familyId, cancellationToken))
                {
                    member.Revoke(reason, now);
                }

                await sessions.SaveChangesAsync(cancellationToken);
                return;
            }
            catch (ConcurrencyConflictException) when (attempt < MaxAttempts)
            {
                // Another request changed a member meanwhile: read the family again.
            }
            catch (ConcurrencyConflictException)
            {
                logger?.LogWarning(
                    "Refresh family revocation ({Reason}) was still conflicting after {Attempts} attempts; the request is rejected and the family can be revoked by the next attempt.",
                    reason,
                    MaxAttempts);
                throw;
            }
        }
    }
}
