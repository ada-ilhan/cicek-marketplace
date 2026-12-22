using Cicek.Application.Abstractions.Identity;
using Cicek.Domain.Identity;
using Microsoft.Extensions.Logging;

namespace Cicek.Application.Auth;

/// <summary>
/// Revokes every unrevoked session in the presented token's family. An unknown token is not an error, so the response does
/// not reveal whether a token was valid. If the revocation keeps conflicting with concurrent rotations of the same family
/// (bounded retries), the conflict is raised and the family stays revocable by the next logout or replay.
/// </summary>
public sealed class LogoutHandler(IRefreshSessionStore sessions, TimeProvider timeProvider, ILogger<LogoutHandler>? logger = null)
{
    public async Task HandleAsync(LogoutCommand command, CancellationToken cancellationToken)
    {
        var session = await sessions.FindByTokenHashAsync(RefreshTokenSecrets.Hash(command.RefreshToken), cancellationToken);
        if (session is null)
        {
            return;
        }

        await sessions.RevokeFamilyAsync(session.FamilyId, RefreshSessionRevocationReason.LoggedOut, timeProvider.GetUtcNow(), cancellationToken, logger);
    }
}
