using Cicek.Domain.Identity;

namespace Cicek.Application.Auth;

/// <summary>
/// The one mapping between <see cref="Portal"/> and its wire value (request bodies, the stored column, the OpenAPI enum).
/// Parsing is exact: ordinal, lower case, no trimming, no numbers, so every other spelling is simply not a portal.
/// </summary>
public static class PortalNames
{
    public const string Customer = "customer";
    public const string Seller = "seller";
    public const string Admin = "admin";

    /// <summary>Every portal in a stable order.</summary>
    public static readonly IReadOnlyList<Portal> All = [Portal.Customer, Portal.Seller, Portal.Admin];

    /// <summary>The portals a public registration may start a session for. Administrators are never registered through the API.</summary>
    public static readonly IReadOnlyList<Portal> Registrable = [Portal.Customer, Portal.Seller];

    public static string ToWire(Portal portal) => portal switch
    {
        Portal.Customer => Customer,
        Portal.Seller => Seller,
        Portal.Admin => Admin,
        _ => throw new ArgumentOutOfRangeException(nameof(portal), portal, "Not a portal."),
    };

    public static bool TryParse(string? value, out Portal portal)
    {
        switch (value)
        {
            case Customer:
                portal = Portal.Customer;
                return true;
            case Seller:
                portal = Portal.Seller;
                return true;
            case Admin:
                portal = Portal.Admin;
                return true;
            default:
                portal = default;
                return false;
        }
    }

    /// <summary>Strict inverse of <see cref="ToWire"/> for stored values; an unknown value is a data fault, never a default.</summary>
    public static Portal Parse(string value) =>
        TryParse(value, out var portal) ? portal : throw new FormatException($"'{value}' is not a portal.");
}
