using Cicek.Domain.Identity;

namespace Cicek.Application.Authorization;

/// <summary>
/// Which accounts may hold a session in which portal. Pure and default-deny: a portal that is not listed admits nobody.
/// It decides from the account's stored roles only; the requested portal is untrusted input and never authorizes by itself.
/// It never adds, removes or elevates a role.
/// </summary>
public static class PortalAdmission
{
    private static readonly HashSet<string> OrdinaryRoles = new(StringComparer.Ordinal) { Roles.Customer, Roles.FloristOwner, Roles.FloristStaff };
    private static readonly HashSet<string> BackofficeRoles = new(StringComparer.Ordinal) { Roles.Administrator, Roles.Support, Roles.Finance };
    private static readonly HashSet<string> AdminPortalRoles = new(StringComparer.Ordinal) { Roles.Administrator, Roles.Support };

    public static bool IsAdmitted(Portal portal, IReadOnlyCollection<string> roles) => portal switch
    {
        // Customer and seller: an ordinary identity with no backoffice role. Owning a shop is never consulted here.
        Portal.Customer or Portal.Seller =>
            roles.Any(OrdinaryRoles.Contains) && !roles.Any(BackofficeRoles.Contains),
        // Administration: Administrator or Support. Finance alone has no approved workflow and is admitted nowhere.
        Portal.Admin => roles.Any(AdminPortalRoles.Contains),
        _ => false,
    };
}
