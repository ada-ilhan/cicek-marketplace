using System.Collections.Immutable;
using Cicek.Api.ErrorHandling;
using Cicek.Domain.Identity;
using Cicek.SharedKernel.Results;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Authorization.Policy;

namespace Cicek.Api.Auth;

/// <summary>
/// The caller's credential must be scoped to one of <see cref="Portals"/>. An empty set never succeeds, which is what the
/// default and fallback policies use so that an endpoint without an explicit portal classification is denied.
/// </summary>
internal sealed class PortalRequirement(IEnumerable<Portal> portals) : IAuthorizationRequirement
{
    public ImmutableHashSet<Portal> Portals { get; } = [.. portals];
}

internal sealed class PortalAuthorizationHandler : AuthorizationHandler<PortalRequirement>
{
    protected override Task HandleRequirementAsync(AuthorizationHandlerContext context, PortalRequirement requirement)
    {
        // Exactly one audience claim (MapInboundClaims is off, so an array "aud" appears as one claim per element).
        var audiences = context.User.FindAll(AuthConstants.AudienceClaim).Take(2).ToList();
        if (audiences.Count == 1
            && PortalAudiences.TryGetPortal(audiences[0].Value, out var portal)
            && requirement.Portals.Contains(portal))
        {
            context.Succeed(requirement);
        }

        return Task.CompletedTask;
    }
}

/// <summary>
/// Turns a failed <see cref="PortalRequirement"/> into the documented 403 <c>auth.portal_forbidden</c> problem. Everything else
/// (401 challenges, permission failures, success) is delegated to the framework handler unchanged.
/// </summary>
internal sealed class PortalAuthorizationResultHandler : IAuthorizationMiddlewareResultHandler
{
    private readonly AuthorizationMiddlewareResultHandler _default = new();

    public Task HandleAsync(RequestDelegate next, HttpContext context, AuthorizationPolicy policy, PolicyAuthorizationResult authorizeResult)
    {
        if (authorizeResult.Forbidden
            && authorizeResult.AuthorizationFailure?.FailedRequirements.OfType<PortalRequirement>().Any() == true)
        {
            // Generic on purpose: the required portal is not disclosed.
            return PortalErrors.Forbidden.ToProblem().ExecuteAsync(context);
        }

        return _default.HandleAsync(next, context, policy, authorizeResult);
    }
}

internal static class PortalErrors
{
    public static readonly Error Forbidden = Error.Forbidden("auth.portal_forbidden", "This credential cannot be used here.");
}

internal static class PortalAuthorizationExtensions
{
    /// <summary>Authenticated caller whose credential is scoped to one of <paramref name="portals"/>.</summary>
    public static TBuilder RequirePortal<TBuilder>(this TBuilder builder, params Portal[] portals)
        where TBuilder : IEndpointConventionBuilder
    {
        ArgumentOutOfRangeException.ThrowIfZero(portals.Length);
        return builder.RequireAuthorization(policy => policy
            .RequireAuthenticatedUser()
            .AddRequirements(new PortalRequirement(portals)));
    }

    /// <summary>Portal-scoped credential that also holds <paramref name="permission"/>.</summary>
    public static TBuilder RequirePortalPermission<TBuilder>(this TBuilder builder, string permission, params Portal[] portals)
        where TBuilder : IEndpointConventionBuilder
    {
        ArgumentOutOfRangeException.ThrowIfZero(portals.Length);
        return builder.RequireAuthorization(policy => policy
            .RequireAuthenticatedUser()
            .AddRequirements(new PortalRequirement(portals), new PermissionRequirement(permission)));
    }
}
