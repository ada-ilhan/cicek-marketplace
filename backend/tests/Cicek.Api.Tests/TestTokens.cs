using System.Security.Claims;
using System.Text;
using Microsoft.IdentityModel.JsonWebTokens;
using Microsoft.IdentityModel.Tokens;

namespace Cicek.Api.Tests;

/// <summary>
/// Test-side token minter. It deliberately does not use the production issuer: tests that probe the audience rules need to
/// produce credentials the issuer would never produce (no audience, two audiences, legacy or unknown audiences, roles that no
/// portal admits), with audience literals written out here rather than shared with the production code.
/// </summary>
internal static class TestTokens
{
    public const string CustomerAudience = "cicek-customer";
    public const string SellerAudience = "cicek-seller";
    public const string AdminAudience = "cicek-admin";
    public const string LegacyAudience = "cicek-clients";

    public static string Mint(
        string signingKey,
        DateTime expires,
        IReadOnlyCollection<string> audiences,
        IReadOnlyCollection<string> roles,
        Guid? subject = null,
        string issuer = "cicek-api",
        string algorithm = SecurityAlgorithms.HmacSha256)
    {
        var claims = new List<Claim> { new("sub", (subject ?? Guid.NewGuid()).ToString()) };
        claims.AddRange(roles.Select(r => new Claim("role", r)));

        var descriptor = new SecurityTokenDescriptor
        {
            Issuer = issuer,
            Subject = new ClaimsIdentity(claims),
            NotBefore = expires.AddMinutes(-20),
            IssuedAt = expires.AddMinutes(-20),
            Expires = expires,
            SigningCredentials = new SigningCredentials(new SymmetricSecurityKey(Encoding.UTF8.GetBytes(signingKey)), algorithm),
        };

        if (audiences.Count == 1)
        {
            descriptor.Audience = audiences.Single();
        }
        else if (audiences.Count > 1)
        {
            // An "aud" array: a list of strings is written as a JSON array.
            descriptor.Claims = new Dictionary<string, object> { ["aud"] = audiences.ToList() };
        }

        return new JsonWebTokenHandler().CreateToken(descriptor);
    }

    /// <summary>A currently valid token signed with the test host's key.</summary>
    public static string Valid(string audience, params string[] roles) =>
        Mint(ApiTestHost.SigningKey, DateTime.UtcNow.AddMinutes(5), [audience], roles);
}
