namespace Cicek.Api.Middleware;

/// <summary>
/// Refuses a request whose query string or path contains the null character (U+0000) with the standard validation
/// problem (400). Request bodies are checked by <see cref="Cicek.Api.Endpoints.ValidationFilter{T}"/>.
/// </summary>
internal sealed class NullCharacterMiddleware(RequestDelegate next)
{
    public async Task InvokeAsync(HttpContext context)
    {
        var errors = new Dictionary<string, string[]>(StringComparer.Ordinal);
        foreach (var (key, values) in context.Request.Query)
        {
            if (NullCharacterGuard.Contains(key) || values.Any(NullCharacterGuard.Contains))
            {
                errors[NullCharacterGuard.Contains(key) ? "query" : $"query.{key}"] = [NullCharacterGuard.Message];
            }
        }

        if (NullCharacterGuard.Contains(context.Request.Path.Value))
        {
            errors["path"] = [NullCharacterGuard.Message];
        }

        if (errors.Count == 0)
        {
            await next(context);
            return;
        }

        await Results.ValidationProblem(errors, title: "Invalid request").ExecuteAsync(context);
    }
}
