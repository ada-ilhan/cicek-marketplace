namespace Cicek.Api.Endpoints;

internal static class ResponseCachingExtensions
{
    /// <summary>
    /// Marks the responses of the endpoints that pass through it as not storable by any cache. Used where the body can carry personal data whose
    /// visibility depends on the caller's current standing (e.g. delivery details of an order), so a shared or browser
    /// cache can never serve it again after that standing changed.
    /// </summary>
    public static TBuilder NoStore<TBuilder>(this TBuilder builder) where TBuilder : IEndpointConventionBuilder =>
        builder.AddEndpointFilter(async (context, next) =>
        {
            context.HttpContext.Response.Headers.CacheControl = "no-store";
            return await next(context);
        });
}
