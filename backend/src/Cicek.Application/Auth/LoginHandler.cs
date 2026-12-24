using Cicek.Application.Abstractions.Identity;
using Cicek.Application.Authorization;
using Cicek.SharedKernel.Results;

namespace Cicek.Application.Auth;

/// <summary>
/// Signs an account in to one portal. Order matters: the password is verified first (with the existing lockout accounting), and
/// only an account that is admitted to the requested portal gets a session family and an access token. A correct password that
/// is refused for portal ineligibility is answered exactly like a wrong password, creates no session row and never
/// increments the failed-attempt counter (a correct password resets it, as for any successful verification; wrong passwords still count).
/// </summary>
public sealed class LoginHandler(IUserAccounts accounts, AuthSessionIssuer sessionIssuer)
{
    public async Task<Result<AuthSessionDto>> HandleAsync(LoginCommand command, CancellationToken cancellationToken)
    {
        if (!PortalNames.TryParse(command.Portal, out var portal))
        {
            return AuthErrors.InvalidPortal;
        }

        var verified = await accounts.VerifyCredentialsAsync(command.Email, command.Password, cancellationToken);
        if (!verified.IsSuccess)
        {
            return verified.Error;
        }

        if (!PortalAdmission.IsAdmitted(portal, verified.Value.Roles))
        {
            return AuthErrors.InvalidCredentials;
        }

        return await sessionIssuer.StartAsync(verified.Value, portal, cancellationToken);
    }
}
