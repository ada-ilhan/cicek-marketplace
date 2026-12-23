namespace Cicek.Domain.Shops;

/// <summary>What the application policy decided about one more submission by an applicant.</summary>
public enum ShopApplicationVerdict
{
    Allowed,

    /// <summary>The applicant already has a shop waiting for approval.</summary>
    PendingApplicationExists,

    /// <summary>The applicant used all submissions of the rolling window.</summary>
    QuotaExhausted,
}

public readonly record struct ShopApplicationDecision(ShopApplicationVerdict Verdict, int RetryAfterSeconds = 0);

/// <summary>
/// Owner-selected initial policy for shop applications (not usage-derived thresholds): at most one application waiting for
/// approval, and at most three successful submissions (new applications and resubmissions together) in a rolling 24 hours.
/// There is deliberately no cap on approved shops. Pure rules only; the application layer supplies the facts under a
/// per-applicant lock.
/// </summary>
public static class ShopApplicationPolicy
{
    public const int MaxPendingApplications = 1;

    public const int MaxSubmissionsInWindow = 3;

    public const int MaxRetryAfterSeconds = 86_400;

    public static readonly TimeSpan Window = TimeSpan.FromHours(24);

    /// <summary>
    /// The time to evaluate and record with: UTC, cut to whole microseconds (what the database stores), so the value compared
    /// is exactly the value that was stored and the window boundary is exact.
    /// </summary>
    public static DateTimeOffset Normalize(DateTimeOffset now) =>
        new(now.UtcTicks - (now.UtcTicks % TimeSpan.TicksPerMicrosecond), TimeSpan.Zero);

    /// <summary>A submission counts while it is strictly newer than this; one exactly a window old has expired.</summary>
    public static DateTimeOffset WindowStart(DateTimeOffset now) => now - Window;

    /// <param name="pendingApplications">The applicant's shops currently waiting for approval.</param>
    /// <param name="newestSubmissionsInWindow">
    /// The applicant's submissions strictly inside the window, newest first (at least the newest
    /// <see cref="MaxSubmissionsInWindow"/> of them).
    /// </param>
    /// <param name="now">The normalized evaluation time.</param>
    public static ShopApplicationDecision Evaluate(int pendingApplications, IReadOnlyList<DateTimeOffset> newestSubmissionsInWindow, DateTimeOffset now)
    {
        ArgumentNullException.ThrowIfNull(newestSubmissionsInWindow);
        if (pendingApplications >= MaxPendingApplications)
        {
            return new ShopApplicationDecision(ShopApplicationVerdict.PendingApplicationExists);
        }

        if (newestSubmissionsInWindow.Count < MaxSubmissionsInWindow)
        {
            return new ShopApplicationDecision(ShopApplicationVerdict.Allowed);
        }

        // Another submission is possible once the window holds fewer than the maximum: the third newest one must expire
        // (earlier ones expire before it). It expires at the instant it is a whole window old, so round up to whole seconds.
        var releaseAt = newestSubmissionsInWindow[MaxSubmissionsInWindow - 1] + Window;
        var seconds = (int)Math.Min(MaxRetryAfterSeconds, Math.Max(1, Math.Ceiling((releaseAt - now).TotalSeconds)));
        return new ShopApplicationDecision(ShopApplicationVerdict.QuotaExhausted, seconds);
    }
}
