using System.Globalization;
using System.Security.Claims;
using System.Threading.RateLimiting;
using Cicek.Api.Auth;
using Cicek.Api.Configuration;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.Extensions.DependencyInjection.Extensions;

namespace Cicek.Api.RateLimiting;

/// <summary>
/// Per-client-IP limits (see <see cref="ClientPartition"/>). The client IP is taken from X-Forwarded-For only when the
/// immediate peer is a trusted proxy (the BFF), see <c>TrustedProxies</c>. Account-level brute force is additionally
/// limited by Identity lockout.
/// </summary>
internal static class RateLimitPolicies
{
    public const string Auth = "auth";
    public const string Upload = "upload";

    /// <summary>Shared by new shop applications and resubmissions: one counter per client IP across both operations.</summary>
    public const string ShopApplication = "shop-application";

    /// <summary>The shop-application limit as one value, so tests can shorten the window; production uses the defaults below.</summary>
    internal sealed record ShopApplicationLimit(int Permits, TimeSpan Window);

    public static IServiceCollection AddApiRateLimiting(this IServiceCollection services, IConfiguration configuration)
    {
        var authPermitsPerMinute = configuration.GetValue("RateLimiting:AuthPermitsPerMinute", 10);
        var uploadPermitsPerMinute = configuration.GetValue("RateLimiting:UploadPermitsPerMinute", 30);
        var globalPermitsPerMinute = configuration.GetValue("RateLimiting:GlobalPermitsPerMinute", 600);

        // Initial owner-selected operational value (not usage-derived): 20 attempts, successful or not, per client IP per 10 minutes.
        var shopApplicationPermits = configuration.GetValue("RateLimiting:ShopApplicationPermitsPer10Minutes", 20);

        // TrustedPeers is registered once, by AddTrustedProxies; without it the key function fails loudly instead of guessing.
        services.TryAddSingleton(new ShopApplicationLimit(shopApplicationPermits, TimeSpan.FromMinutes(10)));
        services.AddRateLimiter(options =>
        {
            options.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
            options.OnRejected = async (context, cancellationToken) =>
            {
                if (context.Lease.TryGetMetadata(MetadataName.RetryAfter, out var retryAfter))
                {
                    context.HttpContext.Response.Headers.RetryAfter =
                        ((int)Math.Ceiling(retryAfter.TotalSeconds)).ToString(CultureInfo.InvariantCulture);
                }

                await Results.Problem(
                        statusCode: StatusCodes.Status429TooManyRequests,
                        title: "Too many requests",
                        detail: "Please wait before trying again.",
                        extensions: new Dictionary<string, object?> { ["code"] = "rate_limited" })
                    .ExecuteAsync(context.HttpContext);
            };

            options.GlobalLimiter = PartitionedRateLimiter.Create<HttpContext, string>(http =>
                RateLimitPartition.GetFixedWindowLimiter(ClientKey(http), _ => new FixedWindowRateLimiterOptions
                {
                    PermitLimit = globalPermitsPerMinute,
                    Window = TimeSpan.FromMinutes(1),
                    QueueLimit = 0,
                }));

            options.AddPolicy(Auth, http =>
                RateLimitPartition.GetFixedWindowLimiter(ClientKey(http), _ => new FixedWindowRateLimiterOptions
                {
                    PermitLimit = authPermitsPerMinute,
                    Window = TimeSpan.FromMinutes(1),
                    QueueLimit = 0,
                }));

            options.AddPolicy(ShopApplication, http =>
            {
                var limit = http.RequestServices.GetRequiredService<ShopApplicationLimit>();
                return RateLimitPartition.GetFixedWindowLimiter(ShopApplicationKey(http), _ => new FixedWindowRateLimiterOptions
                {
                    PermitLimit = limit.Permits,
                    Window = limit.Window,
                    QueueLimit = 0,
                });
            });

            options.AddPolicy(Upload, http =>
                RateLimitPartition.GetFixedWindowLimiter(ClientKey(http), _ => new FixedWindowRateLimiterOptions
                {
                    PermitLimit = uploadPermitsPerMinute,
                    Window = TimeSpan.FromMinutes(1),
                    QueueLimit = 0,
                }));
        });

        return services;
    }

    /// <summary>
    /// The shop-application partition. A resolved client address (the request did not end at a trusted proxy) is counted per
    /// client. If the peer is still a configured trusted proxy, the proxy did not say who the client is (for example the BFF
    /// runs without a trusted hop), and counting the proxy's own address would put every applicant into one quota; the
    /// authenticated account (a signed token claim, never a header) is counted instead, with the same limits. Anything that
    /// cannot be attributed shares one small fail-closed bucket; there is no unlimited path.
    /// </summary>
    internal static string ShopApplicationKey(HttpContext http)
    {
        var address = http.Connection.RemoteIpAddress;
        if (address is not null && !http.RequestServices.GetRequiredService<TrustedPeers>().Contains(address))
        {
            return "ip:" + ClientPartition.KeyFor(address);
        }

        return Guid.TryParse(http.User.FindFirstValue(AuthConstants.SubjectClaim), out var userId) ? "user:" + userId : "unattributed";
    }

    private static string ClientKey(HttpContext http) => ClientPartition.KeyFor(http.Connection.RemoteIpAddress);
}
