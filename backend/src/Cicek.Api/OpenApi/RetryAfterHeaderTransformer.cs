using Cicek.Api.RateLimiting;
using Microsoft.AspNetCore.OpenApi;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.OpenApi;

namespace Cicek.Api.OpenApi;

/// <summary>
/// Documents the <c>Retry-After</c> response header (whole seconds) on the 429 response of the shop application operations,
/// where both the IP rate limit and the rolling submission quota answer with it. Other operations are left unchanged.
/// </summary>
internal sealed class RetryAfterHeaderTransformer : IOpenApiOperationTransformer
{
    private const string HeaderName = "Retry-After";

    public Task TransformAsync(OpenApiOperation operation, OpenApiOperationTransformerContext context, CancellationToken cancellationToken)
    {
        var limited = context.Description.ActionDescriptor.EndpointMetadata
            .OfType<EnableRateLimitingAttribute>()
            .Any(a => a.PolicyName == RateLimitPolicies.ShopApplication);

        if (limited
            && operation.Responses is not null
            && operation.Responses.TryGetValue("429", out var response)
            && response is OpenApiResponse concrete)
        {
            concrete.Headers ??= new Dictionary<string, IOpenApiHeader>();
            concrete.Headers[HeaderName] = new OpenApiHeader
            {
                Description = "Whole seconds to wait before the request may succeed.",
                Schema = new OpenApiSchema { Type = JsonSchemaType.Integer, Format = "int32" },
            };
        }

        return Task.CompletedTask;
    }
}
