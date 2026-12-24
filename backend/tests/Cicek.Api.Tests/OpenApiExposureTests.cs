using System.Net;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;

namespace Cicek.Api.Tests;

/// <summary>
/// The OpenAPI document and the Swagger UI are a Development convenience only. Each environment is exercised with its own host:
/// a Testing result is no evidence about Production, so Production (and an unknown environment name) are started for real.
/// </summary>
[Collection(ApiCollection.Name)]
public sealed class OpenApiExposureTests(ApiTestHost host)
{
    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private static readonly string[] DocumentationPaths = ["/openapi/v1.json", "/swagger", "/swagger/index.html", "/openapi"];

    /// <summary>Starts a host in the named environment with the same test database and a valid production-grade baseline.</summary>
    private WebApplicationFactory<Program> HostIn(string environment)
    {
        var settings = host.RequiredSettings.AppConfiguration();
        settings["Auth:Jwt:SigningKey"] = ApiTestHost.SigningKey;
        var production = environment != "Development" && environment != "Testing";
        if (production)
        {
            // What a non-development environment must declare to start at all (see ProductionSafetyTests).
            settings["ReverseProxy:KnownNetworks:0"] = "10.20.0.0/24";
            settings["Database:SslMode"] = "Require";
            settings["Media:Provider"] = "None";
            settings["Marketplace:AllowAnyExternalImageHost"] = "false";
        }
        else
        {
            settings["Media:Provider"] = "Local";
            settings["Media:LocalPath"] = host.MediaDirectory;
            settings["Marketplace:AllowAnyExternalImageHost"] = "true";
        }

        return new WebApplicationFactory<Program>().WithWebHostBuilder(builder =>
        {
            builder.UseEnvironment(environment);
            foreach (var (key, value) in settings)
            {
                builder.UseSetting(key, value);
            }
        });
    }

    [Theory]
    [InlineData("Production")]
    [InlineData("Staging")]
    [InlineData("Testing")]
    public async Task Outside_development_neither_the_document_nor_the_swagger_ui_is_served(string environment)
    {
        host.SkipIfUnavailable();
        await using var factory = HostIn(environment);
        using var client = factory.CreateClient();

        foreach (var path in DocumentationPaths)
        {
            Assert.Equal(HttpStatusCode.NotFound, (await client.GetAsync(path, Ct)).StatusCode);
        }
    }

    [Fact]
    public async Task In_development_the_document_and_the_swagger_ui_are_served_anonymously()
    {
        host.SkipIfUnavailable();
        await using var factory = HostIn("Development");
        using var client = factory.CreateClient();

        var document = await client.GetAsync("/openapi/v1.json", Ct);
        Assert.Equal(HttpStatusCode.OK, document.StatusCode);
        Assert.Contains("\"/api/v1/auth/login\"", await document.Content.ReadAsStringAsync(Ct), StringComparison.Ordinal);
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/swagger/index.html", Ct)).StatusCode);
    }

    [Fact]
    public async Task An_unmatched_route_stays_404_in_every_environment()
    {
        host.SkipIfUnavailable();
        foreach (var environment in new[] { "Development", "Testing", "Production" })
        {
            await using var factory = HostIn(environment);
            using var client = factory.CreateClient();

            Assert.Equal(HttpStatusCode.NotFound, (await client.GetAsync("/no-such-route", Ct)).StatusCode);
            Assert.Equal(HttpStatusCode.NotFound, (await client.GetAsync("/api/v1/no-such-route", Ct)).StatusCode);
        }
    }
}
