using System.Collections.Frozen;
using Cicek.Domain.Identity;

namespace Cicek.Api.Auth;

/// <summary>
/// One JWT audience per portal. The audience is the only separator between portal credentials (one signing key, one scheme),
/// so the values are fixed in code and cannot be re-enabled or widened by configuration.
/// </summary>
internal static class PortalAudiences
{
    public const string Customer = "cicek-customer";
    public const string Seller = "cicek-seller";
    public const string Admin = "cicek-admin";

    private static readonly FrozenDictionary<string, Portal> ByAudience = new Dictionary<string, Portal>(StringComparer.Ordinal)
    {
        [Customer] = Portal.Customer,
        [Seller] = Portal.Seller,
        [Admin] = Portal.Admin,
    }.ToFrozenDictionary(StringComparer.Ordinal);

    public static string For(Portal portal) => portal switch
    {
        Portal.Customer => Customer,
        Portal.Seller => Seller,
        Portal.Admin => Admin,
        _ => throw new ArgumentOutOfRangeException(nameof(portal), portal, "Unknown portal."),
    };

    /// <summary>Exact, case-sensitive match; anything else (including the retired legacy audience) is not a portal.</summary>
    public static bool TryGetPortal(string? audience, out Portal portal)
    {
        portal = default;
        return audience is not null && ByAudience.TryGetValue(audience, out portal);
    }

    /// <summary>
    /// Token audience validation: the token must carry exactly one audience and it must be a portal audience.
    /// Fails closed for missing, empty, duplicated, multiple, unknown, wrong-case and legacy audiences.
    /// </summary>
    public static bool IsExactlyOnePortalAudience(IEnumerable<string>? audiences)
    {
        if (audiences is null)
        {
            return false;
        }

        string? only = null;
        var count = 0;
        foreach (var audience in audiences)
        {
            if (++count > 1)
            {
                return false;
            }

            only = audience;
        }

        return count == 1 && TryGetPortal(only, out _);
    }
}
