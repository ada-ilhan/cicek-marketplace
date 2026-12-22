namespace Cicek.Infrastructure.Persistence.Configurations;

/// <summary>
/// Builds check-constraint SQL for enum-like columns. Values come from C# enum names and configured currency codes
/// (never user input) and are restricted to ASCII letters, digits and underscores, so the literals need no escaping.
/// </summary>
internal static class CheckConstraints
{
    public static string InList(string column, IEnumerable<string> allowedValues, bool allowNull)
    {
        var values = string.Join(", ", allowedValues.Select(v =>
            v.All(c => char.IsAsciiLetterOrDigit(c) || c == '_')
                ? $"'{v}'"
                : throw new ArgumentException($"Unsupported constraint value '{v}'.", nameof(allowedValues))));
        var inList = $"{column} IN ({values})";
        return allowNull ? $"{column} IS NULL OR {inList}" : inList;
    }
}
