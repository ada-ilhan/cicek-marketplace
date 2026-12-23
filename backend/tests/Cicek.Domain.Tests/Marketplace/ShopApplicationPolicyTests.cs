using Cicek.Domain.Shops;
using Cicek.SharedKernel.Domain;

namespace Cicek.Domain.Tests.Marketplace;

public sealed class ShopApplicationPolicyTests
{
    private static readonly DateTimeOffset Now = new(2030, 1, 15, 12, 0, 0, TimeSpan.Zero);

    private static DateTimeOffset[] Newest(params TimeSpan[] agesNewestFirst) => [.. agesNewestFirst.Select(age => Now - age)];

    [Fact]
    public void The_approved_initial_values_are_one_pending_and_three_per_24_hours()
    {
        Assert.Equal(1, ShopApplicationPolicy.MaxPendingApplications);
        Assert.Equal(3, ShopApplicationPolicy.MaxSubmissionsInWindow);
        Assert.Equal(TimeSpan.FromHours(24), ShopApplicationPolicy.Window);
    }

    [Fact]
    public void Nothing_pending_and_fewer_than_three_recent_submissions_is_allowed()
    {
        Assert.Equal(ShopApplicationVerdict.Allowed, ShopApplicationPolicy.Evaluate(0, [], Now).Verdict);
        Assert.Equal(ShopApplicationVerdict.Allowed, ShopApplicationPolicy.Evaluate(0, Newest(TimeSpan.FromHours(1), TimeSpan.FromHours(2)), Now).Verdict);
    }

    [Theory]
    [InlineData(1)]
    [InlineData(2)]
    public void A_pending_application_blocks_another_even_with_quota_left_and_before_the_quota_is_judged(int pending)
    {
        var decision = ShopApplicationPolicy.Evaluate(pending, Newest(TimeSpan.FromHours(1), TimeSpan.FromHours(2), TimeSpan.FromHours(3)), Now);

        Assert.Equal(ShopApplicationVerdict.PendingApplicationExists, decision.Verdict);
        Assert.Equal(0, decision.RetryAfterSeconds);
    }

    [Fact]
    public void Three_recent_submissions_exhaust_the_quota_until_the_third_newest_expires()
    {
        var decision = ShopApplicationPolicy.Evaluate(
            0, Newest(TimeSpan.FromHours(1), TimeSpan.FromHours(2), TimeSpan.FromHours(5)), Now);

        Assert.Equal(ShopApplicationVerdict.QuotaExhausted, decision.Verdict);
        Assert.Equal((int)TimeSpan.FromHours(19).TotalSeconds, decision.RetryAfterSeconds); // 5 h old: it leaves the window in 19 h
    }

    [Fact]
    public void With_more_than_three_in_the_window_the_release_is_the_third_newest_not_the_oldest()
    {
        // Newest first: 1 h, 2 h, 3 h, 20 h. One more is possible only when two have expired, i.e. when the 3 h one has (21 h from now).
        var decision = ShopApplicationPolicy.Evaluate(
            0, Newest(TimeSpan.FromHours(1), TimeSpan.FromHours(2), TimeSpan.FromHours(3), TimeSpan.FromHours(20)), Now);

        Assert.Equal((int)TimeSpan.FromHours(21).TotalSeconds, decision.RetryAfterSeconds);
    }

    [Fact]
    public void Retry_after_is_rounded_up_so_it_never_advertises_an_earlier_time_than_the_policy_allows()
    {
        var thirdNewest = Now - ShopApplicationPolicy.Window + TimeSpan.FromMilliseconds(1);
        var decision = ShopApplicationPolicy.Evaluate(0, [Now, Now, thirdNewest], Now);

        Assert.Equal(1, decision.RetryAfterSeconds);

        var later = ShopApplicationPolicy.Evaluate(0, [Now, Now, Now - ShopApplicationPolicy.Window + TimeSpan.FromSeconds(10.2)], Now);
        Assert.Equal(11, later.RetryAfterSeconds);
    }

    [Fact]
    public void Retry_after_stays_within_one_second_and_one_window()
    {
        var justNow = ShopApplicationPolicy.Evaluate(0, [Now, Now, Now], Now);
        Assert.Equal(ShopApplicationPolicy.MaxRetryAfterSeconds, justNow.RetryAfterSeconds);

        var skewed = ShopApplicationPolicy.Evaluate(0, [Now, Now, Now + TimeSpan.FromDays(2)], Now); // a row stamped by a clock that runs ahead
        Assert.Equal(ShopApplicationPolicy.MaxRetryAfterSeconds, skewed.RetryAfterSeconds);

        var expiredAlready = ShopApplicationPolicy.Evaluate(0, [Now, Now, Now - ShopApplicationPolicy.Window], Now);
        Assert.Equal(1, expiredAlready.RetryAfterSeconds);
    }

    [Fact]
    public void A_submission_exactly_one_window_old_has_expired()
    {
        Assert.Equal(Now - ShopApplicationPolicy.Window, ShopApplicationPolicy.WindowStart(Now)); // the repository filter is: submitted_at > WindowStart
    }

    [Fact]
    public void Evaluation_time_is_utc_and_cut_to_whole_microseconds_like_the_database_stores_it()
    {
        var local = new DateTimeOffset(2030, 1, 15, 15, 0, 0, TimeSpan.FromHours(3)).AddTicks(7_654_327);

        var normalized = ShopApplicationPolicy.Normalize(local);

        Assert.Equal(TimeSpan.Zero, normalized.Offset);
        Assert.Equal(0, normalized.UtcTicks % TimeSpan.TicksPerMicrosecond);
        Assert.Equal(local.UtcTicks - (local.UtcTicks % TimeSpan.TicksPerMicrosecond), normalized.UtcTicks);
        Assert.Equal(normalized, ShopApplicationPolicy.Normalize(normalized));
    }

    [Fact]
    public void A_submission_needs_an_applicant_and_a_shop()
    {
        Assert.Throws<DomainException>(() => new ShopSubmission(Guid.Empty, Guid.NewGuid(), ShopSubmissionKind.Application, Now));
        Assert.Throws<DomainException>(() => new ShopSubmission(Guid.NewGuid(), Guid.Empty, ShopSubmissionKind.Resubmission, Now));

        var submission = new ShopSubmission(Guid.NewGuid(), Guid.NewGuid(), ShopSubmissionKind.Resubmission, Now);
        Assert.NotEqual(Guid.Empty, submission.Id);
        Assert.Equal(Now, submission.SubmittedAt);
    }
}
