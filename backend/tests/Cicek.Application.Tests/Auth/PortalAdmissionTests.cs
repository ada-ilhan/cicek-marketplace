using Cicek.Application.Auth;
using Cicek.Application.Authorization;
using Cicek.Domain.Identity;

namespace Cicek.Application.Tests.Auth;

/// <summary>
/// The admission matrix is written out here from the product rules (ADR 0016 / M3b design), not derived from the production
/// implementation: customer and seller portals admit the ordinary roles only, the admin portal admits Administrator and Support
/// only, Finance is admitted nowhere, and any backoffice role keeps an account out of the ordinary portals.
/// </summary>
public sealed class PortalAdmissionTests
{
    [Theory]
    [InlineData(Portal.Customer, new[] { "Customer" }, true)]
    [InlineData(Portal.Customer, new[] { "FloristOwner" }, true)]
    [InlineData(Portal.Customer, new[] { "FloristStaff" }, true)]
    [InlineData(Portal.Customer, new[] { "Customer", "FloristOwner" }, true)]
    [InlineData(Portal.Customer, new[] { "Administrator" }, false)]
    [InlineData(Portal.Customer, new[] { "Support" }, false)]
    [InlineData(Portal.Customer, new[] { "Finance" }, false)]
    [InlineData(Portal.Customer, new[] { "Customer", "Administrator" }, false)]
    [InlineData(Portal.Customer, new[] { "Customer", "Support" }, false)]
    [InlineData(Portal.Customer, new[] { "Customer", "Finance" }, false)]
    [InlineData(Portal.Customer, new string[0], false)]
    [InlineData(Portal.Customer, new[] { "Unknown" }, false)]
    [InlineData(Portal.Seller, new[] { "Customer" }, true)]
    [InlineData(Portal.Seller, new[] { "FloristOwner" }, true)]
    [InlineData(Portal.Seller, new[] { "FloristStaff" }, true)]
    [InlineData(Portal.Seller, new[] { "FloristOwner", "Administrator" }, false)]
    [InlineData(Portal.Seller, new[] { "Finance" }, false)]
    [InlineData(Portal.Seller, new string[0], false)]
    [InlineData(Portal.Admin, new[] { "Administrator" }, true)]
    [InlineData(Portal.Admin, new[] { "Support" }, true)]
    [InlineData(Portal.Admin, new[] { "Administrator", "Support" }, true)]
    [InlineData(Portal.Admin, new[] { "Administrator", "Customer" }, true)]
    [InlineData(Portal.Admin, new[] { "Finance" }, false)]
    [InlineData(Portal.Admin, new[] { "Customer" }, false)]
    [InlineData(Portal.Admin, new[] { "FloristOwner" }, false)]
    [InlineData(Portal.Admin, new string[0], false)]
    [InlineData(Portal.Admin, new[] { "administrator" }, false)] // role names are exact
    public void Admission_matrix(Portal portal, string[] roles, bool expected)
    {
        Assert.Equal(expected, PortalAdmission.IsAdmitted(portal, roles));
    }

    [Fact]
    public void An_undefined_portal_admits_nobody()
    {
        Assert.All(Roles.All, role => Assert.False(PortalAdmission.IsAdmitted((Portal)0, [role])));
        Assert.All(Roles.All, role => Assert.False(PortalAdmission.IsAdmitted((Portal)99, [role])));
    }

    [Fact]
    public void Finance_alone_is_admitted_by_no_portal()
    {
        Assert.All(PortalNames.All, portal => Assert.False(PortalAdmission.IsAdmitted(portal, [Roles.Finance])));
    }

    [Fact]
    public void Finance_next_to_an_admin_role_follows_the_admin_rule_and_never_widens_the_ordinary_portals()
    {
        // Admin portal: Administrator or Support decides; a Finance role beside it changes nothing.
        Assert.True(PortalAdmission.IsAdmitted(Portal.Admin, [Roles.Administrator, Roles.Finance]));
        Assert.True(PortalAdmission.IsAdmitted(Portal.Admin, [Roles.Support, Roles.Finance]));
        // Ordinary portals: any backoffice role (Finance included) keeps the account out.
        Assert.False(PortalAdmission.IsAdmitted(Portal.Customer, [Roles.Customer, Roles.Finance]));
        Assert.False(PortalAdmission.IsAdmitted(Portal.Seller, [Roles.FloristOwner, Roles.Finance]));
        Assert.False(PortalAdmission.IsAdmitted(Portal.Customer, [Roles.Administrator, Roles.Finance]));
    }

    /// <summary>
    /// The matrix shared with the BFF (contracts/portal-admission.fixture.json, executed there by Vitest independently): every
    /// one of the 64 subsets of the six roles at all three portals, plus edge cases. The expected values are authored in the
    /// file, not computed from either implementation.
    /// </summary>
    [Fact]
    public void The_shared_fixture_covers_every_role_subset_at_every_portal_and_matches()
    {
        using var document = System.Text.Json.JsonDocument.Parse(
            File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "Fixtures", "portal-admission.fixture.json")));
        var root = document.RootElement;

        var names = root.GetProperty("roleNames").EnumerateArray().Select(e => e.GetString()!).ToArray();
        Assert.Equal(Roles.All.Order(StringComparer.Ordinal), names.Order(StringComparer.Ordinal));
        Assert.Equal(PortalNames.All.Select(PortalNames.ToWire).Order(StringComparer.Ordinal),
            root.GetProperty("portals").EnumerateArray().Select(e => e.GetString()!).Order(StringComparer.Ordinal));

        var subsets = root.GetProperty("subsets").EnumerateArray().ToArray();
        Assert.Equal(1 << names.Length, subsets.Length);
        var distinct = subsets.Select(s => string.Join('|', s.GetProperty("roles").EnumerateArray().Select(e => e.GetString()!).Order(StringComparer.Ordinal)));
        Assert.Equal(subsets.Length, distinct.Distinct(StringComparer.Ordinal).Count());
        // Every role of every subset is one of the six real names, so a misspelt role cannot leave a real subset untested.
        Assert.All(subsets, s => Assert.All(s.GetProperty("roles").EnumerateArray().Select(e => e.GetString()!), role => Assert.Contains(role, names)));

        var cases = subsets.Concat(root.GetProperty("edgeCases").EnumerateArray()).ToArray();
        Assert.True(cases.Length > subsets.Length);
        foreach (var entry in cases)
        {
            var roles = entry.GetProperty("roles").EnumerateArray().Select(e => e.GetString()!).ToArray();
            foreach (var portal in PortalNames.All)
            {
                var expected = entry.GetProperty(PortalNames.ToWire(portal)).GetBoolean();
                Assert.True(
                    expected == PortalAdmission.IsAdmitted(portal, roles),
                    $"{PortalNames.ToWire(portal)} with [{string.Join(", ", roles)}]: the fixture says {expected}.");
            }
        }
    }
}

public sealed class PortalNamesTests
{
    [Theory]
    [InlineData("customer", Portal.Customer)]
    [InlineData("seller", Portal.Seller)]
    [InlineData("admin", Portal.Admin)]
    public void Exact_lowercase_values_parse_and_round_trip(string wire, Portal expected)
    {
        Assert.True(PortalNames.TryParse(wire, out var portal));
        Assert.Equal(expected, portal);
        Assert.Equal(wire, PortalNames.ToWire(portal));
        Assert.Equal(expected, PortalNames.Parse(wire));
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData(" ")]
    [InlineData("Customer")]
    [InlineData("CUSTOMER")]
    [InlineData("Admin")]
    [InlineData(" customer")]
    [InlineData("customer ")]
    [InlineData("customer\n")]
    [InlineData("1")]
    [InlineData("0")]
    [InlineData("all")]
    [InlineData("administrator")]
    [InlineData("support")]
    [InlineData("cicek-customer")]
    public void Every_other_spelling_is_not_a_portal(string? wire)
    {
        Assert.False(PortalNames.TryParse(wire, out var portal));
        Assert.Equal(default, portal);
        if (wire is not null)
        {
            Assert.Throws<FormatException>(() => PortalNames.Parse(wire));
        }
    }

    [Fact]
    public void An_undefined_portal_has_no_wire_value()
    {
        Assert.Throws<ArgumentOutOfRangeException>(() => PortalNames.ToWire((Portal)0));
        Assert.Throws<ArgumentOutOfRangeException>(() => PortalNames.ToWire((Portal)42));
    }

    [Fact]
    public void Every_portal_has_a_wire_name_and_an_admission_rule()
    {
        Assert.Equal(Enum.GetValues<Portal>().Order(), PortalNames.All.Order());
        Assert.All(Enum.GetValues<Portal>(), portal =>
        {
            Assert.True(PortalNames.TryParse(PortalNames.ToWire(portal), out var parsed));
            Assert.Equal(portal, parsed);
            Assert.Contains(Roles.All, role => PortalAdmission.IsAdmitted(portal, [role]));
        });
    }

    [Fact]
    public void Public_registration_never_offers_the_admin_portal()
    {
        Assert.Equal([Portal.Customer, Portal.Seller], PortalNames.Registrable);
    }

    [Theory]
    [InlineData("customer", true)]
    [InlineData("seller", true)]
    [InlineData("admin", false)]
    [InlineData("Customer", false)]
    [InlineData("", false)]
    [InlineData(null, false)]
    public void Registration_validation_accepts_only_registrable_portals(string? portal, bool valid)
    {
        var result = new RegisterCustomerCommandValidator().Validate(new RegisterCustomerCommand("a@example.com", "long-enough-pass", portal!));

        Assert.Equal(valid, result.IsValid);
        if (!valid)
        {
            Assert.Contains(result.Errors, e => e.PropertyName == "Portal");
        }
    }

    [Theory]
    [InlineData("customer", true)]
    [InlineData("seller", true)]
    [InlineData("admin", true)]
    [InlineData("ADMIN", false)]
    [InlineData(" admin", false)]
    [InlineData("1", false)]
    [InlineData("", false)]
    [InlineData(null, false)]
    public void Login_and_refresh_validation_accept_exactly_the_three_portals(string? portal, bool valid)
    {
        var login = new LoginCommandValidator().Validate(new LoginCommand("a@example.com", "x", portal!));
        var refresh = new RefreshTokensCommandValidator().Validate(new RefreshTokensCommand("token", portal!));

        Assert.Equal(valid, login.IsValid);
        Assert.Equal(valid, refresh.IsValid);
    }
}
