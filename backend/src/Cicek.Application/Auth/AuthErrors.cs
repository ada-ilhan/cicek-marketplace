using Cicek.SharedKernel.Results;

namespace Cicek.Application.Auth;

public static class AuthErrors
{
    public static readonly Error InvalidCredentials = Error.Unauthorized(
        "auth.invalid_credentials",
        "The email or password is incorrect, or the account is temporarily locked.");

    public static readonly Error InvalidRefreshToken = Error.Unauthorized(
        "auth.invalid_refresh_token",
        "The session has expired. Please sign in again.");

    public static readonly Error RefreshSuperseded = Error.Conflict(
        "auth.refresh_superseded",
        "The session was renewed by another request.");

    public static readonly Error EmailAlreadyRegistered = Error.Conflict(
        "auth.email_taken",
        "An account with this email address already exists.");

    /// <summary>
    /// Defensive: request validation rejects an invalid portal before a handler runs, so this only guards direct callers.
    /// </summary>
    public static readonly Error InvalidPortal = Error.Validation(
        "auth.invalid_portal",
        "The portal must be one of: customer, seller, admin.");

    public static readonly Error UserNotFound = Error.Unauthorized(
        "auth.user_not_found",
        "The account no longer exists.");
}
