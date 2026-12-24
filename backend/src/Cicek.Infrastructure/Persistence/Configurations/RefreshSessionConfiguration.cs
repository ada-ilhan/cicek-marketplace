using Cicek.Application.Auth;
using Cicek.Domain.Identity;
using Cicek.Infrastructure.Identity;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using Microsoft.EntityFrameworkCore.Storage.ValueConversion;

namespace Cicek.Infrastructure.Persistence.Configurations;

internal sealed class RefreshSessionConfiguration : IEntityTypeConfiguration<RefreshSession>
{
    public void Configure(EntityTypeBuilder<RefreshSession> builder)
    {
        builder.ToTable("idn_refresh_sessions", table =>
        {
            table.HasCheckConstraint(
                "ck_idn_refresh_sessions_reason",
                CheckConstraints.InList("REVOCATION_REASON", Enum.GetNames<RefreshSessionRevocationReason>(), allowNull: true));

            // Null only for a row written before portal binding. A per-row check cannot say anything about the rest of the family:
            // family-wide consistency is kept by the domain (the portal is set once and copied) and checked under the family lock.
            table.HasCheckConstraint(
                "ck_idn_refresh_sessions_portal",
                CheckConstraints.InList("PORTAL", PortalNames.All.Select(PortalNames.ToWire), allowNull: true));
        });

        builder.HasKey(s => s.Id);
        builder.Property(s => s.Id).ValueGeneratedNever();

        // Lookup key for every refresh/logout request.
        builder.Property(s => s.TokenHash).HasMaxLength(RefreshSession.TokenHashLength).IsUnicode(false).IsFixedLength().IsRequired();
        builder.HasIndex(s => s.TokenHash).IsUnique();

        builder.Property(s => s.RevocationReason).HasConversion<string>().HasMaxLength(32).IsUnicode(false);

        // Lower-case wire values through the one explicit mapping (never the enum names, which are capitalised). Unknown stored
        // text throws instead of defaulting. Immutable after the insert: an attempt to change it fails at SaveChanges. This is an
        // application-level guard only; the runtime role keeps its table-level UPDATE privilege.
        var portal = builder.Property(s => s.Portal)
            .HasConversion(new ValueConverter<Portal, string>(
                value => PortalNames.ToWire(value),
                text => PortalNames.Parse(text)))
            .HasMaxLength(16)
            .IsUnicode(false);
        portal.Metadata.SetAfterSaveBehavior(PropertySaveBehavior.Throw);
        builder.HasIndex(s => s.FamilyId);
        builder.HasIndex(s => s.UserId);

        // Sessions are security state, not business records: deleting a user removes them.
        builder.HasOne<AppUser>().WithMany().HasForeignKey(s => s.UserId).OnDelete(DeleteBehavior.Cascade);

        // Two concurrent rotations of the same token must not both succeed.
        builder.Property<long>(AppDbContext.RowVersionProperty).IsConcurrencyToken();
    }
}
