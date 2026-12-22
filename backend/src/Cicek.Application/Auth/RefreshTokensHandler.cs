using Cicek.Application.Abstractions.Identity;
using Cicek.Domain.Identity;
using Cicek.SharedKernel.Results;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Cicek.Application.Auth;

/// <summary>
/// Rotates a refresh token. Reuse of an already-rotated token revokes the whole family because it
/// indicates the token was copied. A lost concurrent rotation (two requests racing with the same
/// token) is rejected without revoking the family, so the winning request's session stays valid.
/// The store serialises rotation and revocation per family, so a revocation that was decided can never miss a session.
/// </summary>
public sealed class RefreshTokensHandler(
    IRefreshSessionStore sessions,
    IUserAccounts accounts,
    AuthSessionIssuer sessionIssuer,
    TimeProvider timeProvider,
    IOptions<RefreshTokenOptions> options,
    ILogger<RefreshTokensHandler> logger)
{
    public async Task<Result<AuthSessionDto>> HandleAsync(RefreshTokensCommand command, CancellationToken cancellationToken)
    {
        var now = timeProvider.GetUtcNow();
        var presentedHash = RefreshTokenSecrets.Hash(command.RefreshToken);
        var session = await sessions.FindByTokenHashAsync(presentedHash, cancellationToken);
        if (session is null)
        {
            return AuthErrors.InvalidRefreshToken;
        }

        switch (session.GetState(now))
        {
            case RefreshSessionState.AlreadyRotated:
                logger.LogWarning(
                    "Refresh token reuse detected for user {UserId}, family {FamilyId}; revoking family.",
                    session.UserId,
                    session.FamilyId);

                // A failure here is thrown, never turned into a result: the family is then still active.
                await sessions.RevokeFamilyAsync(session.FamilyId, RefreshSessionRevocationReason.ReuseDetected, now);
                return AuthErrors.InvalidRefreshToken;
            case RefreshSessionState.Expired:
            case RefreshSessionState.Revoked:
                return AuthErrors.InvalidRefreshToken;
            case RefreshSessionState.Active:
                break;
            default:
                throw new InvalidOperationException("Unhandled refresh session state.");
        }

        var account = await accounts.FindByIdAsync(session.UserId, cancellationToken);
        if (account is null || account.IsLockedOut)
        {
            await sessions.RevokeFamilyAsync(session.FamilyId, RefreshSessionRevocationReason.AdministrativeAction, now);
            return AuthErrors.InvalidRefreshToken;
        }

        var (token, hash) = RefreshTokenSecrets.Generate();
        var rotation = await sessions.RotateAsync(session.FamilyId, presentedHash, hash, now, options.Value.TokenLifetime, cancellationToken);
        switch (rotation.Outcome)
        {
            case RefreshRotationOutcome.Rotated:
                return sessionIssuer.Build(account, token, rotation.Successor!);
            case RefreshRotationOutcome.Superseded:
                logger.LogInformation("Concurrent rotation of a refresh session for user {UserId}; rejecting the losing request.", session.UserId);
                return AuthErrors.RefreshSuperseded;
            default:
                return AuthErrors.InvalidRefreshToken;
        }
    }
}
