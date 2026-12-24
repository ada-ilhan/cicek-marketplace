using System.Text.Json.Nodes;
using Cicek.Application.Auth;
using Cicek.Domain.Identity;
using Microsoft.AspNetCore.OpenApi;
using Microsoft.OpenApi;

namespace Cicek.Api.OpenApi;

/// <summary>
/// The portal travels as an exact lowercase string. The commands declare it as a string (so a malformed value is a validation
/// error, not a binding failure), so the closed value set is documented here for the generated client.
/// </summary>
internal sealed class PortalEnumSchemaTransformer : IOpenApiSchemaTransformer
{
    private const string PropertyName = "portal";

    public Task TransformAsync(OpenApiSchema schema, OpenApiSchemaTransformerContext context, CancellationToken cancellationToken)
    {
        var type = context.JsonTypeInfo.Type;
        IReadOnlyList<Portal>? values =
            type == typeof(RegisterCustomerCommand) ? PortalNames.Registrable
            : type == typeof(LoginCommand) || type == typeof(RefreshTokensCommand) ? PortalNames.All
            : null;

        if (values is not null
            && schema.Properties is not null
            && schema.Properties.TryGetValue(PropertyName, out var property)
            && property is OpenApiSchema concrete)
        {
            concrete.Enum = values.Select(v => (JsonNode)JsonValue.Create(PortalNames.ToWire(v))!).ToList();
        }

        return Task.CompletedTask;
    }
}
