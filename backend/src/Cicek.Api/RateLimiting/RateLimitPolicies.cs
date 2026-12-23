using System.Globalization;
using System.Threading.RateLimiting;
using Microsoft.AspNetCore.RateLimiting;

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

    public static IServiceCollection AddApiRateLimiting(this IServiceCollection services, IConfiguration configuration)
    {
        var authPermitsPerMinute = configuration.GetValue("RateLimiting:AuthPermitsPerMinute", 10);
        var uploadPermitsPerMinute = configuration.GetValue("RateLimiting:UploadPermitsPerMinute", 30);
        var globalPermitsPerMinute = configuration.GetValue("RateLimiting:GlobalPermitsPerMinute", 600);

        // Initial owner-selected operational value (not usage-derived): 20 attempts, successful or not, per client IP per 10 minutes.
        var shopApplicationPermits = configuration.GetValue("RateLimiting:ShopApplicationPermitsPer10Minutes", 20);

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
                RateLimitPartition.GetFixedWindowLimiter(ClientKey(http), _ => new FixedWindowRateLimiterOptions
                {
                    PermitLimit = shopApplicationPermits,
                    Window = TimeSpan.FromMinutes(10),
                    QueueLimit = 0,
                }));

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

    private static string ClientKey(HttpContext http) => ClientPartition.KeyFor(http.Connection.RemoteIpAddress);
}
