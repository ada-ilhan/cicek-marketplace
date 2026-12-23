using Microsoft.AspNetCore.HttpOverrides;
using Microsoft.Extensions.Options;

namespace Cicek.Api.Configuration;

/// <summary>
/// The only peers whose <c>X-Forwarded-For</c> is believed: the BFF instances (and a proxy in front of the API, if
/// any), listed as single addresses (<c>ReverseProxy:KnownProxies</c>) or subnets (<c>ReverseProxy:KnownNetworks</c>,
/// because container addresses are not fixed). Exactly one hop is read: the entry that trusted peer added. Outside
/// development and test at least one entry is required (<see cref="TrustedProxySafetyValidator"/>): without one every user
/// behind the BFF would be counted as the BFF's own address.
/// </summary>
internal static class TrustedProxies
{
    public static IServiceCollection AddTrustedProxies(this IServiceCollection services, IConfiguration configuration)
    {
        var peers = TrustedPeers.FromConfiguration(configuration);
        services.AddSingleton(peers);
        services.AddSingleton<IValidateOptions<ForwardedHeadersOptions>, TrustedProxySafetyValidator>();
        services.AddOptions<ForwardedHeadersOptions>().ValidateOnStart();
        services.Configure<ForwardedHeadersOptions>(options =>
        {
            options.ForwardedHeaders = ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedProto;
            options.ForwardLimit = 1;
            foreach (var proxy in peers.Proxies)
            {
                options.KnownProxies.Add(proxy);
            }

            foreach (var network in peers.Networks)
            {
                options.KnownIPNetworks.Add(network);
            }
        });
        return services;
    }
}
