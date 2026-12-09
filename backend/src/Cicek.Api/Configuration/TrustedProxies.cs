using System.Net;
using Microsoft.AspNetCore.HttpOverrides;

namespace Cicek.Api.Configuration;

/// <summary>
/// The only peers whose <c>X-Forwarded-For</c> is believed: the BFF instances (and a proxy in front of the API, if
/// any), listed as single addresses (<c>ReverseProxy:KnownProxies</c>) or subnets (<c>ReverseProxy:KnownNetworks</c>,
/// because container addresses are not fixed). Exactly one hop is read: the entry that trusted peer added.
/// </summary>
internal static class TrustedProxies
{
    public static IServiceCollection AddTrustedProxies(this IServiceCollection services, IConfiguration configuration) =>
        services.Configure<ForwardedHeadersOptions>(options =>
        {
            options.ForwardedHeaders = ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedProto;
            options.ForwardLimit = 1;
            foreach (var proxy in configuration.GetSection("ReverseProxy:KnownProxies").Get<string[]>() ?? [])
            {
                options.KnownProxies.Add(IPAddress.Parse(proxy));
            }

            foreach (var network in configuration.GetSection("ReverseProxy:KnownNetworks").Get<string[]>() ?? [])
            {
                options.KnownIPNetworks.Add(ParseNetwork(network));
            }
        });

    private static System.Net.IPNetwork ParseNetwork(string value) =>
        System.Net.IPNetwork.TryParse(value, out var network) && network.PrefixLength > 0
            ? network
            : throw new InvalidOperationException(
                $"ReverseProxy:KnownNetworks entry '{value}' is not usable. List the specific proxy subnets in CIDR form; trusting every address is refused.");
}
