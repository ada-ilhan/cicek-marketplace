using System.Globalization;
using Cicek.SharedKernel.Results;

namespace Cicek.Api.ErrorHandling;

/// <summary>Maps expected application failures (<see cref="Error"/>) to RFC 9457 Problem Details.</summary>
internal static class ProblemResults
{
    public const string CodeExtension = "code";

    public static IResult ToProblem(this Error error)
    {
        IResult problem = TypedResults.Problem(
            statusCode: StatusFor(error.Kind),
            title: TitleFor(error.Kind),
            detail: error.Message,
            extensions: new Dictionary<string, object?> { [CodeExtension] = error.Code });

        // Only a rate-limit style failure that knows when the request may succeed carries the header (RFC 9110 delay-seconds).
        return error.RetryAfterSeconds is { } seconds ? new RetryAfterResult(problem, seconds) : problem;
    }

    public static int StatusFor(ErrorKind kind) => kind switch
    {
        ErrorKind.Validation => StatusCodes.Status400BadRequest,
        ErrorKind.NotFound => StatusCodes.Status404NotFound,
        ErrorKind.Conflict => StatusCodes.Status409Conflict,
        ErrorKind.Unauthorized => StatusCodes.Status401Unauthorized,
        ErrorKind.Forbidden => StatusCodes.Status403Forbidden,
        ErrorKind.Unavailable => StatusCodes.Status503ServiceUnavailable,
        ErrorKind.TooManyRequests => StatusCodes.Status429TooManyRequests,
        _ => StatusCodes.Status500InternalServerError,
    };

    private static string TitleFor(ErrorKind kind) => kind switch
    {
        ErrorKind.Validation => "Invalid request",
        ErrorKind.NotFound => "Not found",
        ErrorKind.Conflict => "Conflict",
        ErrorKind.Unauthorized => "Unauthorized",
        ErrorKind.Forbidden => "Forbidden",
        ErrorKind.Unavailable => "Service unavailable",
        ErrorKind.TooManyRequests => "Too many requests",
        _ => "Error",
    };
}

/// <summary>Writes the Retry-After header (whole seconds) and then the wrapped problem response.</summary>
internal sealed class RetryAfterResult(IResult inner, int seconds) : IResult
{
    public Task ExecuteAsync(HttpContext httpContext)
    {
        ArgumentNullException.ThrowIfNull(httpContext);
        httpContext.Response.Headers.RetryAfter = seconds.ToString(CultureInfo.InvariantCulture);
        return inner.ExecuteAsync(httpContext);
    }
}
