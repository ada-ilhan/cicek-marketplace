using Cicek.Application.Abstractions.Identity;
using Cicek.Domain.Identity;

namespace Cicek.Application.Auth;

/// <summary>
/// Revokes every unrevoked session in the presented token's family. An unknown token is not an error, so the response does
/// not reveal whether a token was valid. If the revocation itself fails the failure is thrown (the family is then still
/// active): sign-out is never reported as done unless the revocation committed.
/// </summary>
public sealed class LogoutHandler(IRefreshSessionStore sessions, TimeProvider timeProvider)
{
    public async Task HandleAsync(LogoutCommand command, CancellationToken cancellationToken)
    {
        var session = await sessions.FindByTokenHashAsync(RefreshTokenSecrets.Hash(command.RefreshToken), cancellationToken);
        if (session is null)
        {
            return;
        }

        await sessions.RevokeFamilyAsync(session.FamilyId, RefreshSessionRevocationReason.LoggedOut, timeProvider.GetUtcNow());
    }
}
