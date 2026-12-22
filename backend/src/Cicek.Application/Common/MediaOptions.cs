using System.ComponentModel.DataAnnotations;
using Cicek.Domain.Shops;

namespace Cicek.Application.Common;

/// <summary>Configuration section "Media" (image uploads).</summary>
public sealed class MediaOptions
{
    public const string SectionName = "Media";

    /// <summary>
    /// "None" (default; uploads are refused) or "Local" (DEVELOPMENT/TEST ONLY: files on the API host's disk).
    /// A production object-storage adapter implements <c>IImageStorage</c> and is selected here later.
    /// </summary>
    [Required]
    public string Provider { get; set; } = "None";

    /// <summary>Directory for the Local provider (created if missing).</summary>
    public string? LocalPath { get; set; }

    [Range(10_000, 20_000_000)]
    public int MaxBytes { get; set; } = 5_000_000;

    /// <summary>Upper bound of stored images per shop (limits abuse and storage growth).</summary>
    [Range(1, 10_000)]
    public int MaxImagesPerShop { get; set; } = 300;

    /// <summary>
    /// Upper bound while the shop is still in onboarding (pending approval or rejected): enough for a logo and a few profile
    /// images, and a small bound on what an unvetted account can store. Product policy, not a capacity claim.
    /// </summary>
    [Range(1, 10_000)]
    public int MaxImagesPerUnapprovedShop { get; set; } = 5;

    /// <summary>
    /// Image allowance for a shop in <paramref name="status"/>; zero where uploads are not allowed at all. A shop that already
    /// holds more than its allowance keeps everything it has (nothing is deleted) and simply cannot add more until its allowance grows.
    /// </summary>
    public int MaxImagesFor(ShopStatus status) => status switch
    {
        ShopStatus.PendingApproval or ShopStatus.Rejected => MaxImagesPerUnapprovedShop,
        ShopStatus.Active or ShopStatus.Inactive => MaxImagesPerShop,
        _ => 0,
    };
}
