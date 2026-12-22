using System.Collections.Frozen;
using System.Net.Sockets;
using System.Text.RegularExpressions;
using Cicek.Application.Abstractions.Persistence;
using Microsoft.EntityFrameworkCore;
using Npgsql;

namespace Cicek.Infrastructure.Persistence;

/// <summary>
/// Maps PostgreSQL SQLSTATE codes (and Npgsql connectivity failures) to provider-neutral <see cref="DatabaseFailure"/>
/// values. Raw server messages never leave this layer except in server-side logs.
/// </summary>
internal sealed partial class PostgresErrorClassifier : IDatabaseErrorClassifier
{
    private const string UniqueViolation = "23505";
    private const string ForeignKeyViolation = "23503";
    private const string DeadlockDetected = "40P01";
    private const string SerializationFailure = "40001";
    private const string LockNotAvailable = "55P03";
    private const string QueryCanceled = "57014";
    private const string RaiseException = "P0001";

    /// <summary>
    /// Connectivity, availability and connect-time authentication errors: class 08 (connection exception), 28 (invalid
    /// authorization specification), 53300 (too many connections), 57P01-57P03 (shutdown, cannot connect now) and 57014
    /// (statement timeout / cancellation). 25P02 (transaction aborted) is deliberately absent: it is a consequence of an
    /// earlier error, not an outage.
    /// </summary>
    private static readonly FrozenSet<string> UnavailableStates = new[]
    {
        "08000", "08001", "08003", "08004", "08006", "08007", "08P01",
        "28000", "28P01",
        "53300",
        "57P01", "57P02", "57P03",
        QueryCanceled,
    }.ToFrozenSet(StringComparer.Ordinal);

    public DatabaseFailure? Classify(Exception exception)
    {
        if (exception is DbUpdateConcurrencyException)
        {
            return new DatabaseFailure(DatabaseFailureKind.ConcurrencyConflict, null);
        }

        for (var current = exception; current is not null; current = current.InnerException)
        {
            switch (current)
            {
                case PostgresException postgres:
                    return ClassifySqlState(postgres.SqlState, postgres.MessageText);
                case NpgsqlException { InnerException: SocketException or IOException or TimeoutException }:
                case NpgsqlException { IsTransient: true }:
                    return new DatabaseFailure(DatabaseFailureKind.Unavailable, null);
            }
        }

        return null;
    }

    /// <summary>Classification by SQLSTATE; <paramref name="message"/> is only read for the documented application-error contract.</summary>
    internal static DatabaseFailure ClassifySqlState(string sqlState, string message)
    {
        var provider = string.IsNullOrEmpty(sqlState) ? null : sqlState;
        return sqlState switch
        {
            UniqueViolation => new DatabaseFailure(DatabaseFailureKind.UniqueViolation, provider),
            ForeignKeyViolation => new DatabaseFailure(DatabaseFailureKind.ReferenceViolation, provider),
            DeadlockDetected or SerializationFailure or LockNotAvailable => new DatabaseFailure(DatabaseFailureKind.TransientContention, provider),
            RaiseException => new DatabaseFailure(DatabaseFailureKind.ApplicationRule, provider, ExtractApplicationCode(message)),
            _ when UnavailableStates.Contains(sqlState) => new DatabaseFailure(DatabaseFailureKind.Unavailable, provider),
            _ => new DatabaseFailure(DatabaseFailureKind.Unknown, provider),
        };
    }

    /// <summary>
    /// Database-raised application errors (<c>RAISE EXCEPTION</c> with SQLSTATE P0001) follow the contract
    /// <c>'&lt;code&gt;: message'</c> where &lt;code&gt; is a stable lower-case identifier such as "schema_access.role_not_found".
    /// </summary>
    internal static string? ExtractApplicationCode(string message)
    {
        var match = ApplicationCodePattern().Match(message);
        return match.Success ? match.Groups["code"].Value : null;
    }

    [GeneratedRegex(@"^(?<code>[a-z][a-z0-9_]*(\.[a-z0-9_]+)+):", RegexOptions.CultureInvariant)]
    private static partial Regex ApplicationCodePattern();

    /// <summary>
    /// Operator-facing, credential-free description of a failure: "SQLSTATE 28P01" for a server error, "NETWORK" when the server
    /// could not be reached, "ERROR" otherwise. Never includes the server message, host name or connection string.
    /// </summary>
    public static string Describe(Exception exception)
    {
        for (var current = exception; current is not null; current = current.InnerException)
        {
            if (current is PostgresException postgres)
            {
                return $"SQLSTATE {postgres.SqlState}";
            }
        }

        return Instance.Classify(exception)?.Kind == DatabaseFailureKind.Unavailable ? "NETWORK" : "ERROR";
    }

    private static readonly PostgresErrorClassifier Instance = new();
}
