using System.ComponentModel.DataAnnotations;
using Cicek.Infrastructure.Persistence;
using Npgsql;

namespace Cicek.Infrastructure.Tests;

/// <summary>Configuration validation and connection-string construction (no database needed).</summary>
public sealed class PostgresConnectionStringTests
{
    private static DatabaseOptions Valid() => new()
    {
        Host = "db.internal",
        Database = "cicek",
        Username = "cicek_app",
        Password = "p;Host=evil.example;Password=x",
    };

    private static List<ValidationResult> Validate(DatabaseOptions options)
    {
        var results = new List<ValidationResult>();
        Validator.TryValidateObject(options, new ValidationContext(options), results, validateAllProperties: true);
        return results;
    }

    [Fact]
    public void Valid_options_pass_validation()
    {
        Assert.Empty(Validate(Valid()));
    }

    [Theory]
    [InlineData("Role", "cicek_owner x")]
    [InlineData("Role", "x -c search_path=public")]
    [InlineData("Role", "Cicek_Owner")]
    [InlineData("Role", "cicek_owner\n")]
    [InlineData("SslMode", "Require\n")]
    [InlineData("Role", "role;DROP")]
    [InlineData("SslMode", "bogus")]
    [InlineData("SslMode", "")]
    [InlineData("Port", 0)]
    [InlineData("Port", 70000)]
    [InlineData("Host", "")]
    [InlineData("Database", "")]
    [InlineData("Username", "")]
    [InlineData("Password", "")]
    [InlineData("ConnectionTimeoutSeconds", 0)]
    [InlineData("MaxPoolSize", 0)]
    public void Invalid_values_are_rejected(string property, object value)
    {
        var options = Valid();
        typeof(DatabaseOptions).GetProperty(property)!.SetValue(options, value);

        Assert.NotEmpty(Validate(options));
    }

    [Fact]
    public void Role_is_optional()
    {
        var options = Valid();
        options.Role = null;

        Assert.Empty(Validate(options));
        Assert.True(string.IsNullOrEmpty(new NpgsqlConnectionStringBuilder(PostgresConnectionStrings.Build(options)).Options));
    }

    [Fact]
    public void The_connection_string_carries_the_hardened_settings()
    {
        var options = Valid();
        options.Role = "cicek_owner";
        options.SslMode = "VerifyFull";

        var builder = new NpgsqlConnectionStringBuilder(PostgresConnectionStrings.Build(options));

        Assert.Equal("db.internal", builder.Host);
        Assert.Equal(5432, builder.Port);
        Assert.Equal("cicek", builder.Database);
        Assert.Equal("cicek_app", builder.Username);
        Assert.Equal(SslMode.VerifyFull, builder.SslMode);
        Assert.False(builder.IncludeErrorDetail);
        Assert.False(builder.PersistSecurityInfo);
        Assert.Equal("cicek", builder.SearchPath);
        Assert.Equal("-c role=cicek_owner", builder.Options);
        Assert.True(builder.Pooling);
        Assert.Equal(options.MaxPoolSize, builder.MaxPoolSize);
        Assert.Equal(options.ConnectionTimeoutSeconds, builder.Timeout);
        Assert.Equal(options.CommandTimeoutSeconds, builder.CommandTimeout);
        Assert.Equal(options.ConnectionLifetimeSeconds, builder.ConnectionLifetime);
    }

    [Fact]
    public void A_password_with_connection_string_syntax_cannot_inject_attributes()
    {
        var options = Valid();

        var builder = new NpgsqlConnectionStringBuilder(PostgresConnectionStrings.Build(options));

        Assert.Equal("p;Host=evil.example;Password=x", builder.Password);
        Assert.Equal("db.internal", builder.Host);
    }

    [Fact]
    public void The_operator_facing_endpoint_never_contains_credentials()
    {
        var endpoint = Valid().Endpoint;

        Assert.Equal("db.internal:5432/cicek", endpoint);
        Assert.DoesNotContain("evil", endpoint, StringComparison.Ordinal);
        Assert.DoesNotContain("cicek_app", endpoint, StringComparison.Ordinal);
    }
}
