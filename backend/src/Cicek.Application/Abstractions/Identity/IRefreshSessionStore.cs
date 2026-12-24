using Cicek.Domain.Identity;

namespace Cicek.Application.Abstractions.Identity;

/// <summary>What happened to the presented token when a rotation was attempted.</summary>
public enum RefreshRotationOutcome
{
    /// <summary>The token was consumed and its successor persisted.</summary>
    Rotated,

    /// <summary>Another request rotated the same token first; nothing was written and the family is untouched.</summary>
    Superseded,

    /// <summary>The token is unknown, expired or revoked; nothing was written.</summary>
    Invalid,
}

public sealed record RefreshRotation(RefreshRotationOutcome Outcome, RefreshSession? Successor);

/// <summary>
/// Persistence port for refresh sessions. Rotation and family revocation are separate intent-level operations because
/// the store must serialise them per family (the transaction and the lock are its concern, not the handlers').
/// </summary>
public interface IRefreshSessionStore
{
    /// <summary>Read-only lookup, used to classify a presented token and to learn its family. Not tracked.</summary>
    Task<RefreshSession?> FindByTokenHashAsync(string tokenHash, CancellationToken cancellationToken);

    /// <summary>Stages a session of a brand-new family (sign-in); committed by <see cref="SaveChangesAsync"/>.</summary>
    void Add(RefreshSession session);

    Task SaveChangesAsync(CancellationToken cancellationToken);

    /// <summary>
    /// Revokes every unrevoked session of the family in one transaction, serialised with every rotation and revocation of that
    /// family, and returns only after the commit. Any failure (lock timeout, database error, cancellation) is thrown: the
    /// caller must never report success or treat the family as revoked unless this method returned. There is deliberately no
    /// caller cancellation token: a security-critical revocation must not be aborted by a disconnecting client; the store
    /// bounds the whole operation itself.
    /// </summary>
    Task RevokeFamilyAsync(Guid familyId, RefreshSessionRevocationReason reason, DateTimeOffset now);

    /// <summary>
    /// Under the same per-family serialisation, re-reads the presented session and decides on that fresh state only:
    /// active → rotate and persist the successor; already rotated by someone else → <see cref="RefreshRotationOutcome.Superseded"/>;
    /// anything else → <see cref="RefreshRotationOutcome.Invalid"/>. The persisted portal of the presented session must equal
    /// <paramref name="expectedPortal"/> on that fresh read, otherwise the outcome is Invalid: a stale pre-lock decision can never
    /// rotate a session into credentials for another portal. Nothing is written unless the outcome is Rotated.
    /// </summary>
    Task<RefreshRotation> RotateAsync(
        Guid familyId,
        string presentedTokenHash,
        string newTokenHash,
        DateTimeOffset now,
        TimeSpan tokenLifetime,
        Portal expectedPortal,
        CancellationToken cancellationToken);
}
