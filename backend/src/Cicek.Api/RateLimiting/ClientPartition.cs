using System.Net;
using System.Net.Sockets;

namespace Cicek.Api.RateLimiting;

/// <summary>
/// The rate-limit partition of a client address. An IPv4-mapped IPv6 address is the IPv4 client; an IPv6 client is
/// counted by its /64, the block normally given to one subscriber, so changing addresses inside it gains nothing.
/// </summary>
internal static class ClientPartition
{
    private const int Ipv6PrefixBytes = 8;

    public static string KeyFor(IPAddress? address)
    {
        if (address is null)
        {
            return "unknown";
        }

        if (address.IsIPv4MappedToIPv6)
        {
            address = address.MapToIPv4();
        }

        if (address.AddressFamily != AddressFamily.InterNetworkV6)
        {
            return address.ToString();
        }

        var bytes = address.GetAddressBytes();
        Array.Clear(bytes, Ipv6PrefixBytes, bytes.Length - Ipv6PrefixBytes);
        return $"{new IPAddress(bytes)}/64";
    }
}
