using Cicek.Application.Abstractions.Identity;
using Cicek.Application.Authorization;
using Cicek.SharedKernel.Results;

namespace Cicek.Application.Auth;

/// <summary>
/// Public registration creates a Customer identity and starts a session for the customer or seller portal. It never creates
/// or elevates any other role; the same admission rule as sign-in is applied before the session is created.
/// </summary>
public sealed class RegisterCustomerHandler(IUserAccounts accounts, AuthSessionIssuer sessionIssuer)
{
    public async Task<Result<AuthSessionDto>> HandleAsync(RegisterCustomerCommand command, CancellationToken cancellationToken)
    {
        if (!PortalNames.TryParse(command.Portal, out var portal) || !PortalNames.Registrable.Contains(portal))
        {
            return AuthErrors.InvalidPortal;
        }

        var created = await accounts.CreateCustomerAsync(command.Email, command.Password, cancellationToken);
        if (!created.IsSuccess)
        {
            return created.Error;
        }

        if (!PortalAdmission.IsAdmitted(portal, created.Value.Roles))
        {
            return AuthErrors.InvalidCredentials;
        }

        return await sessionIssuer.StartAsync(created.Value, portal, cancellationToken);
    }
}
