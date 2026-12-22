using System.Net.Sockets;
using Cicek.Application.Abstractions.Persistence;
using Cicek.Infrastructure.Persistence;
using Microsoft.EntityFrameworkCore;
using Npgsql;

namespace Cicek.Infrastructure.Tests;

public sealed class PostgresErrorClassifierTests
{
    private static readonly PostgresErrorClassifier Classifier = new();

    [Theory]
    [InlineData("P0001: schema_access.invalid_grantee: The grantee must be a simple SQL name.", null)]
    [InlineData("schema_access.invalid_grantee: The grantee must be a simple SQL name.", "schema_access.invalid_grantee")]
    [InlineData("schema_access.grantee_not_found: Grantee X does not exist.", "schema_access.grantee_not_found")]
    [InlineData("no code here", null)]
    [InlineData("UPPER.case: rejected", null)]
    [InlineData("nodot: rejected", null)]
    public void Application_error_codes_follow_the_documented_contract(string message, string? expected)
    {
        Assert.Equal(expected, PostgresErrorClassifier.ExtractApplicationCode(message));
    }

    [Fact]
    public void A_database_raised_application_error_carries_its_stable_code()
    {
        var failure = PostgresErrorClassifier.ClassifySqlState("P0001", "orders.invalid_state: not allowed");

        Assert.Equal(DatabaseFailureKind.ApplicationRule, failure.Kind);
        Assert.Equal("orders.invalid_state", failure.ApplicationCode);
        Assert.Equal("P0001", failure.ProviderCode);
    }

    [Fact]
    public void Concurrency_exception_is_classified_without_a_PostgreSQL_exception()
    {
        var failure = Classifier.Classify(new DbUpdateConcurrencyException("conflict"));

        Assert.Equal(DatabaseFailureKind.ConcurrencyConflict, failure?.Kind);
    }

    [Fact]
    public void Non_database_exceptions_are_not_classified()
    {
        Assert.Null(Classifier.Classify(new InvalidOperationException("x")));
        Assert.Null(Classifier.Classify(new OperationCanceledException()));
    }

    [Theory]
    [InlineData("23505", DatabaseFailureKind.UniqueViolation)]
    [InlineData("23503", DatabaseFailureKind.ReferenceViolation)]
    [InlineData("40P01", DatabaseFailureKind.TransientContention)]
    [InlineData("55P03", DatabaseFailureKind.TransientContention)]
    [InlineData("40001", DatabaseFailureKind.TransientContention)]
    [InlineData("08001", DatabaseFailureKind.Unavailable)]
    [InlineData("08006", DatabaseFailureKind.Unavailable)]
    [InlineData("28P01", DatabaseFailureKind.Unavailable)]
    [InlineData("28000", DatabaseFailureKind.Unavailable)]
    [InlineData("53300", DatabaseFailureKind.Unavailable)]
    [InlineData("57P01", DatabaseFailureKind.Unavailable)]
    [InlineData("57P03", DatabaseFailureKind.Unavailable)]
    [InlineData("57014", DatabaseFailureKind.Unavailable)]
    public void Known_SQLSTATE_codes_are_classified(string sqlState, DatabaseFailureKind expected)
    {
        var failure = PostgresErrorClassifier.ClassifySqlState(sqlState, "message");

        Assert.Equal(expected, failure.Kind);
        Assert.Equal(sqlState, failure.ProviderCode);
    }

    [Theory]
    [InlineData("23514")] // check violation: a business rule the application should have prevented, not an outage
    [InlineData("23502")] // not-null violation
    [InlineData("42P01")] // undefined table
    [InlineData("42501")] // insufficient privilege
    [InlineData("25P02")] // transaction aborted: a consequence of an earlier error, never "unavailable" or retryable on its own
    [InlineData("XX000")] // internal error
    public void Unrelated_SQLSTATE_codes_stay_unknown(string sqlState)
    {
        Assert.Equal(DatabaseFailureKind.Unknown, PostgresErrorClassifier.ClassifySqlState(sqlState, "message").Kind);
    }

    [Fact]
    public void A_server_exception_inside_a_wrapper_is_found()
    {
        var postgres = new PostgresException("duplicate key", "ERROR", "ERROR", "23505");
        var wrapped = new DbUpdateException("save failed", postgres);

        Assert.Equal(DatabaseFailureKind.UniqueViolation, Classifier.Classify(wrapped)?.Kind);
    }

    [Fact]
    public void A_network_failure_is_unavailable()
    {
        var exception = new NpgsqlException("connect failed", new SocketException((int)SocketError.ConnectionRefused));

        Assert.Equal(DatabaseFailureKind.Unavailable, Classifier.Classify(exception)?.Kind);
        Assert.Equal("NETWORK", PostgresErrorClassifier.Describe(exception));
    }

    [Fact]
    public void A_timeout_while_talking_to_the_server_is_unavailable()
    {
        var exception = new NpgsqlException("timeout", new TimeoutException());

        Assert.Equal(DatabaseFailureKind.Unavailable, Classifier.Classify(exception)?.Kind);
    }

    [Fact]
    public void An_unrelated_driver_error_without_a_network_cause_is_not_called_unavailable()
    {
        Assert.Null(Classifier.Classify(new NpgsqlException("some protocol misuse")));
    }

    [Fact]
    public void Descriptions_never_include_server_messages_or_connection_details()
    {
        var postgres = new PostgresException("password authentication failed for user \"cicek_app\" host=db.internal", "FATAL", "FATAL", "28P01");

        var description = PostgresErrorClassifier.Describe(postgres);

        Assert.Equal("SQLSTATE 28P01", description);
        Assert.DoesNotContain("cicek_app", description, StringComparison.Ordinal);
        Assert.DoesNotContain("db.internal", description, StringComparison.Ordinal);
    }
}
