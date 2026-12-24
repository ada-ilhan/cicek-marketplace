using Cicek.Application.Abstractions.Identity;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.AspNetCore.Authorization;
using Microsoft.Extensions.Options;
using Microsoft.IdentityModel.Tokens;

namespace Cicek.Api.Auth;

internal static class AuthenticationSetup
{
    public static IServiceCollection AddApiAuthentication(this IServiceCollection services)
    {
        services.AddOptions<JwtOptions>()
            .BindConfiguration(JwtOptions.SectionName)
            .ValidateDataAnnotations()
            .ValidateOnStart();

        services.AddSingleton<IAccessTokenIssuer, JwtAccessTokenIssuer>();

        services.AddAuthentication(JwtBearerDefaults.AuthenticationScheme).AddJwtBearer();
        services.AddOptions<JwtBearerOptions>(JwtBearerDefaults.AuthenticationScheme)
            .Configure<IOptions<JwtOptions>>((bearer, jwtOptions) =>
            {
                var jwt = jwtOptions.Value;
                bearer.MapInboundClaims = false;
                bearer.TokenValidationParameters = new TokenValidationParameters
                {
                    ValidIssuer = jwt.Issuer,
                    IssuerSigningKey = JwtAccessTokenIssuer.CreateKey(jwt.SigningKey),
                    ValidAlgorithms = [SecurityAlgorithms.HmacSha256],
                    ValidateIssuer = true,
                    ValidateAudience = true,
                    // Replaces the built-in audience matching: exactly one audience, and it must be a portal audience.
                    AudienceValidator = (audiences, _, _) => PortalAudiences.IsExactlyOnePortalAudience(audiences),
                    ValidateLifetime = true,
                    ValidateIssuerSigningKey = true,
                    RequireExpirationTime = true,
                    ClockSkew = TimeSpan.FromSeconds(30),
                    NameClaimType = AuthConstants.SubjectClaim,
                    RoleClaimType = AuthConstants.RoleClaim,
                };
            });

        services.AddSingleton<IAuthorizationHandler, PermissionAuthorizationHandler>();
        services.AddSingleton<IAuthorizationHandler, PortalAuthorizationHandler>();
        services.AddSingleton<IAuthorizationMiddlewareResultHandler, PortalAuthorizationResultHandler>();

        // Default deny: an authorize call without an explicit portal policy (bare RequireAuthorization) and any API endpoint that
        // carries no authorization metadata at all (see PortalDefaults.DenyUnclassified) are refused: an empty portal set never
        // succeeds. No FallbackPolicy: it would also answer 401 for requests that match no endpoint, which must stay 404.
        services.AddAuthorization(options =>
        {
            var denyUnclassified = new AuthorizationPolicyBuilder()
                .RequireAuthenticatedUser()
                .AddRequirements(new PortalRequirement([]))
                .Build();
            options.DefaultPolicy = denyUnclassified;
            options.AddPolicy(PortalDefaults.DenyUnclassifiedPolicy, denyUnclassified);
        });
        return services;
    }
}
