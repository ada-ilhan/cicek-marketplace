using System.ComponentModel.DataAnnotations;

namespace Cicek.DbMigrator;

/// <summary>Configuration section "Migrator".</summary>
public sealed class MigratorOptions
{
    public const string SectionName = "Migrator";

    /// <summary>Role that receives runtime object privileges (created by db/bootstrap/postgresql).</summary>
    [Required]
    [RegularExpression("^[a-z_][a-z0-9_]{0,62}$")]
    public string RuntimeRole { get; set; } = "cicek_app_role";
}
