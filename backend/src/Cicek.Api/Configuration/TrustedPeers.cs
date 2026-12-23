using System.Net;

namespace Cicek.Api.Configuration;

/// <summary>
/// The configured trusted proxy peers (<c>ReverseProxy:KnownProxies</c> and <c>ReverseProxy:KnownNetworks</c>) exactly as the
/// operator wrote them, without the framework's loopback defaults. A request whose peer address is still one of these after
/// the forwarded-headers middleware came through a trusted proxy that did not tell us who the client is.
/// </summary>
internal sealed class TrustedPeers(IReadOnlyList<IPAddress> proxies, IReadOnlyList<System.Net.IPNetwork> networks)
{
    public static TrustedPeers None { get; } = new([], []);

    public IReadOnlyList<IPAddress> Proxies { get; } = proxies;

    public IReadOnlyList<System.Net.IPNetwork> Networks { get; } = networks;

    public bool IsEmpty => Proxies.Count == 0 && Networks.Count == 0;

    public static TrustedPeers FromConfiguration(IConfiguration configuration)
    {
        var proxies = new List<IPAddress>();
        foreach (var value in configuration.GetSection("ReverseProxy:KnownProxies").Get<string[]>() ?? [])
        {
            proxies.Add(IPAddress.TryParse(value, out var address) && !address.Equals(IPAddress.Any) && !address.Equals(IPAddress.IPv6Any)
                ? address
                : throw new InvalidOperationException($"ReverseProxy:KnownProxies entry '{value}' is not a specific IP address."));
        }

        var networks = new List<System.Net.IPNetwork>();
        foreach (var value in configuration.GetSection("ReverseProxy:KnownNetworks").Get<string[]>() ?? [])
        {
            networks.Add(System.Net.IPNetwork.TryParse(value, out var network) && network.PrefixLength >= MinimumPrefix(network)
                ? network
                : throw new InvalidOperationException(
                    $"ReverseProxy:KnownNetworks entry '{value}' is not usable. List the specific proxy subnets in CIDR form (at least /16 for IPv4 and /48 for IPv6); trusting a wide range is refused."));
        }

        return new TrustedPeers(proxies, networks);
    }

    // A wide range would let any host in it choose its own client address with X-Forwarded-For.
    private static int MinimumPrefix(System.Net.IPNetwork network) =>
        network.BaseAddress.IsIPv4MappedToIPv6 ? 96 + 16 // an IPv4 range written in IPv6 form keeps the IPv4 minimum
        : network.BaseAddress.AddressFamily == System.Net.Sockets.AddressFamily.InterNetwork ? 16 : 48;

    public bool Contains(IPAddress? address)
    {
        if (address is null)
        {
            return false;
        }

        if (address.IsIPv4MappedToIPv6)
        {
            address = address.MapToIPv4();
        }

        return Proxies.Any(p => (p.IsIPv4MappedToIPv6 ? p.MapToIPv4() : p).Equals(address)) || Networks.Any(n => n.Contains(address));
    }
}
