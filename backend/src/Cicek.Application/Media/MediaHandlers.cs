using Cicek.Application.Abstractions.Media;
using Cicek.Application.Abstractions.Persistence;
using Cicek.Application.Common;
using Cicek.Application.Shops;
using Cicek.Domain.Media;
using Cicek.Domain.Shops;
using Cicek.SharedKernel.Results;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;

namespace Cicek.Application.Media;

public sealed record UploadedImageDto(Guid Id, string Url, string ContentType, long SizeBytes);

public sealed record MediaContent(Stream Content, string ContentType, long SizeBytes, string ETag);

public static class MediaErrors
{
    public static readonly Error NotConfigured = Error.Unavailable("media.storage_not_configured", "Image uploads are not available right now.");
    public static readonly Error Empty = Error.Validation("media.empty", "The file is empty.");
    public static readonly Error UnsupportedType = Error.Validation("media.unsupported_type", "Only JPEG, PNG and WebP images are accepted.");
    public static Error TooLarge(int maxBytes) => Error.Validation("media.too_large", $"The image must be at most {maxBytes / 1_000_000.0:0.#} MB.");
    public static readonly Error LimitReached = Error.Conflict("media.limit_reached", "This shop has reached its image limit.");
    public static readonly Error NotFound = Error.NotFound("media.not_found", "Image not found.");
    public static readonly Error InvalidReference = Error.Validation("media.invalid_reference", "An image does not exist or belongs to another shop.");
}

/// <summary>
/// Stores an uploaded image for a shop the caller may manage. The file type is decided from the file's own bytes (never
/// from its name or the client's MIME type), the size is bounded, the storage key is generated, and the file is stored
/// outside the database. Metadata and bytes are written together; if the metadata cannot be saved the bytes are removed.
/// </summary>
public sealed class UploadShopImageHandler(
    ShopAccess access,
    IAppDbContext db,
    IShopMediaQuotaLock quotaLock,
    IImageStorage storage,
    IOptions<MediaOptions> options,
    TimeProvider time)
{
    public async Task<Result<UploadedImageDto>> HandleAsync(Guid shopId, Guid userId, Stream file, CancellationToken ct)
    {
        if (!storage.IsConfigured)
        {
            return MediaErrors.NotConfigured;
        }

        // Early refusal before this handler buffers the file (the HTTP layer has already read the form, up to its transport cap);
        // the authoritative, locked check follows once the file is buffered.
        var membership = await access.RequireMembershipWithStatusAsync(shopId, userId, ShopPermission.ManageCatalog, ct);
        if (!membership.IsSuccess)
        {
            return membership.Error;
        }

        if (!ShopOperationPolicy.Allows(membership.Value, ShopOperation.ManageMedia))
        {
            return ShopAccess.NotOperational;
        }

        var max = options.Value.MaxBytes;
        using var buffer = new MemoryStream();
        var chunk = new byte[16 * 1024];
        int read;
        while ((read = await file.ReadAsync(chunk, ct)) > 0)
        {
            if (buffer.Length + read > max)
            {
                return MediaErrors.TooLarge(max);
            }

            buffer.Write(chunk, 0, read);
        }

        if (buffer.Length == 0)
        {
            return MediaErrors.Empty;
        }

        var bytes = buffer.GetBuffer().AsSpan(0, (int)buffer.Length);
        if (ImageSignature.Detect(bytes) is not { } type)
        {
            return MediaErrors.UnsupportedType;
        }

        // Early refusal (no storage write for an obviously full shop); the authoritative count follows under the quota lock.
        if (await db.MediaImages.CountAsync(m => m.ShopId == shopId, ct) >= options.Value.MaxImagesFor(membership.Value))
        {
            return MediaErrors.LimitReached;
        }

        // The bytes go to storage first, outside any transaction: the shared shop lock is never held across slow client or
        // storage I/O (that would let a slow backend delay an administrator's suspension). Only the metadata write is ordered
        // against the status; if it is refused or fails, the stored object is removed again.
        var image = MediaImage.Create(shopId, type, buffer.Length, userId, time.GetUtcNow());
        buffer.Position = 0;
        await storage.SaveAsync(image.StorageKey, buffer, image.ContentType, ct);
        ShopOperationScope? scope = null;
        try
        {
            var operation = await access.BeginOperationAsync(shopId, userId, ShopPermission.ManageCatalog, ShopOperation.ManageMedia, ct);
            if (!operation.IsSuccess)
            {
                await RemoveStoredObjectAsync(image.StorageKey);
                return operation.Error;
            }

            scope = operation.Value;

            // Concurrent uploads of one shop take turns here: each sees every earlier upload's committed row in its count.
            // The quota is the one of the status read under the shop lock (it cannot change while this scope is open).
            await quotaLock.LockAsync(shopId, ct);
            if (await db.MediaImages.CountAsync(m => m.ShopId == shopId, ct) >= options.Value.MaxImagesFor(scope.Status))
            {
                await scope.DisposeAsync(); // rolls back and releases both locks
                await RemoveStoredObjectAsync(image.StorageKey);
                return MediaErrors.LimitReached;
            }

            db.MediaImages.Add(image);
            await db.SaveChangesAsync(ct);
        }
        catch
        {
            if (scope is not null)
            {
                await scope.DisposeAsync(); // rolls back
            }

            await RemoveStoredObjectAsync(image.StorageKey);
            throw;
        }

        // The commit is outside the cleanup above: if its outcome is unknown the object is kept (an orphaned file is
        // harmless; deleting the bytes of a row that did commit would leave a dangling image).
        await using (scope)
        {
            await scope.CommitAsync(ct);
        }

        return new UploadedImageDto(image.Id, image.Url, image.ContentType, image.SizeBytes);
    }

    /// <summary>Best effort: a storage fault while cleaning up must neither change the answer nor hide the original failure (an orphaned object is harmless).</summary>
    private async Task RemoveStoredObjectAsync(string key)
    {
        try
        {
            await storage.DeleteAsync(key, CancellationToken.None);
        }
        catch (Exception)
        {
            // reconciliation of orphaned objects belongs to the production storage stage
        }
    }
}

/// <summary>Serves a stored image to anyone (public, immutable). Unknown ids and missing files are 404.</summary>
public sealed class GetMediaHandler(IAppDbContext db, IImageStorage storage)
{
    public async Task<Result<MediaContent>> HandleAsync(Guid id, CancellationToken ct)
    {
        var meta = await db.MediaImages.AsNoTracking().Where(m => m.Id == id)
            .Select(m => new { m.StorageKey, m.ContentType, m.SizeBytes })
            .SingleOrDefaultAsync(ct);
        if (meta is null || !storage.IsConfigured)
        {
            return MediaErrors.NotFound;
        }

        var stream = await storage.OpenReadAsync(meta.StorageKey, ct);
        return stream is null
            ? MediaErrors.NotFound
            : new MediaContent(stream, meta.ContentType, meta.SizeBytes, $"\"{id:N}\"");
    }
}

/// <summary>
/// Ensures every platform image referenced by a product or shop exists and belongs to <em>that</em> shop, so one shop can
/// never attach (or swap in) another shop's images. External URLs are checked by <c>ImageUrlPolicy</c>.
/// </summary>
public sealed class MediaReferenceValidator(IAppDbContext db)
{
    /// <param name="shopId">The owning shop, or null when none exists yet (platform images cannot be referenced then).</param>
    public async Task<Result> ValidateAsync(Guid? shopId, IEnumerable<string?> references, CancellationToken ct)
    {
        var ids = new List<Guid>();
        foreach (var reference in references)
        {
            if (ImageReference.TryGetMediaId(reference, out var id))
            {
                ids.Add(id);
            }
        }

        if (ids.Count == 0)
        {
            return Result.Success();
        }

        if (shopId is null)
        {
            return MediaErrors.InvalidReference;
        }

        var distinct = ids.Distinct().ToList();
        var owned = await db.MediaImages.AsNoTracking().CountAsync(m => distinct.Contains(m.Id) && m.ShopId == shopId, ct);
        return owned == distinct.Count ? Result.Success() : MediaErrors.InvalidReference;
    }
}
