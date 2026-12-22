using System.Collections;
using System.Collections.Concurrent;
using System.Reflection;
using System.Text.Json;

namespace Cicek.Api.Middleware;

/// <summary>
/// PostgreSQL text cannot contain the null character (U+0000), so such input must be refused as an invalid request
/// before it reaches the database (where it would surface as an unclassified server error). One place decides what
/// counts as null-character input: <see cref="Message"/> is the single user-facing explanation, <see cref="FindIn"/>
/// walks a request object and the middleware checks the query string and the path. Every other character, including
/// Azerbaijani and other Unicode text, is untouched.
/// </summary>
internal static class NullCharacterGuard
{
    public const string Message = "Text must not contain the null character (U+0000).";

    private const int MaxDepth = 6;

    private static readonly ConcurrentDictionary<Type, PropertyInfo[]> Properties = new();

    public static bool Contains(string? value) => value is not null && value.Contains('\0', StringComparison.Ordinal);

    /// <summary>Camel-case paths (for example <c>items[0].note</c>) of every string property that contains U+0000.</summary>
    public static IReadOnlyList<string> FindIn(object? root)
    {
        var found = new List<string>();
        Walk(root, string.Empty, 0, found);
        return found;
    }

    private static void Walk(object? value, string path, int depth, List<string> found)
    {
        switch (value)
        {
            case null:
                return;
            case string text:
                if (Contains(text))
                {
                    found.Add(path);
                }

                return;
            case IEnumerable items:
                if (depth >= MaxDepth)
                {
                    found.Add(path); // too deep to inspect: refuse rather than let it through unchecked
                    return;
                }

                var index = 0;
                foreach (var item in items)
                {
                    Walk(item, $"{path}[{index++}]", depth + 1, found);
                }

                return;
        }

        var type = value.GetType();
        if (type.Namespace?.StartsWith("Cicek.", StringComparison.Ordinal) != true)
        {
            return;
        }

        if (depth >= MaxDepth)
        {
            found.Add(path);
            return;
        }

        foreach (var property in Properties.GetOrAdd(type, ReadableProperties))
        {
            var name = JsonNamingPolicy.CamelCase.ConvertName(property.Name);
            Walk(property.GetValue(value), path.Length == 0 ? name : $"{path}.{name}", depth + 1, found);
        }
    }

    private static PropertyInfo[] ReadableProperties(Type type) =>
        type.GetProperties(BindingFlags.Public | BindingFlags.Instance)
            .Where(p => p.CanRead && p.GetIndexParameters().Length == 0)
            .ToArray();
}
