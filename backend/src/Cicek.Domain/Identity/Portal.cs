namespace Cicek.Domain.Identity;

/// <summary>
/// The application a session was issued for. Values are explicit and start at 1: the default value (0) is deliberately
/// not a portal, so an uninitialised value can never be mistaken for one.
/// </summary>
public enum Portal
{
    Customer = 1,
    Seller = 2,
    Admin = 3,
}
