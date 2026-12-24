using System.Security.Claims;
using System.Text;
using Cicek.Application.Abstractions.Identity;
using Cicek.Domain.Identity;
using Microsoft.Extensions.Options;
using Microsoft.IdentityModel.JsonWebTokens;
using Microsoft.IdentityModel.Tokens;

namespace Cicek.Api.Auth;

/// <summary>Issues HS256 JWT access tokens. Roles are embedded; permissions are derived server-side.</summary>
internal sealed class JwtAccessTokenIssuer(IOptions<JwtOptions> options, TimeProvider timeProvider) : IAccessTokenIssuer
{
    private readonly JsonWebTokenHandler _handler = new();

    /// <summary>Administrator access tokens never live longer than this, whatever is configured for the other portals.</summary>
    internal static readonly TimeSpan AdminMaxLifetime = TimeSpan.FromMinutes(5);

    public AccessToken Issue(UserAccount account, Portal portal)
    {
        var jwt = options.Value;
        var now = timeProvider.GetUtcNow();
        var lifetime = portal == Portal.Admin && jwt.AccessTokenLifetime > AdminMaxLifetime ? AdminMaxLifetime : jwt.AccessTokenLifetime;
        var expires = now + lifetime;

        var claims = new List<Claim>
        {
            new(JwtRegisteredClaimNames.Sub, account.Id.ToString()),
            new(JwtRegisteredClaimNames.Email, account.Email),
            new(JwtRegisteredClaimNames.Jti, Guid.NewGuid().ToString("N")),
        };
        claims.AddRange(account.Roles.Select(role => new Claim(AuthConstants.RoleClaim, role)));

        var token = _handler.CreateToken(new SecurityTokenDescriptor
        {
            Issuer = jwt.Issuer,
            Audience = PortalAudiences.For(portal),
            Subject = new ClaimsIdentity(claims),
            IssuedAt = now.UtcDateTime,
            NotBefore = now.UtcDateTime,
            Expires = expires.UtcDateTime,
            SigningCredentials = new SigningCredentials(CreateKey(jwt.SigningKey), SecurityAlgorithms.HmacSha256),
        });

        return new AccessToken(token, expires);
    }

    internal static SymmetricSecurityKey CreateKey(string signingKey) => new(Encoding.UTF8.GetBytes(signingKey));
}

internal static class AuthConstants
{
    public const string RoleClaim = "role";
    public const string AudienceClaim = JwtRegisteredClaimNames.Aud;
    public const string SubjectClaim = JwtRegisteredClaimNames.Sub;
}
