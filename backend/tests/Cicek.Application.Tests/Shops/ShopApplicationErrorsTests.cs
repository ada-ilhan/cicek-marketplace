using Cicek.Application.Shops;
using Cicek.Domain.Shops;
using Cicek.SharedKernel.Results;

namespace Cicek.Application.Tests.Shops;

public sealed class ShopApplicationErrorsTests
{
    [Fact]
    public void An_allowed_decision_is_a_success()
    {
        Assert.True(ShopApplicationErrors.ToResult(new ShopApplicationDecision(ShopApplicationVerdict.Allowed)).IsSuccess);
    }

    [Fact]
    public void A_pending_application_is_a_409_conflict_with_its_own_stable_code()
    {
        var result = ShopApplicationErrors.ToResult(new ShopApplicationDecision(ShopApplicationVerdict.PendingApplicationExists));

        Assert.False(result.IsSuccess);
        Assert.Equal("shop.application_pending", result.Error!.Code);
        Assert.Equal(ErrorKind.Conflict, result.Error.Kind);
        Assert.Null(result.Error.RetryAfterSeconds);
    }

    [Fact]
    public void An_exhausted_quota_is_a_too_many_requests_error_that_carries_the_computed_retry_after()
    {
        var result = ShopApplicationErrors.ToResult(new ShopApplicationDecision(ShopApplicationVerdict.QuotaExhausted, 4321));

        Assert.False(result.IsSuccess);
        Assert.Equal("shop.application_limit_reached", result.Error!.Code);
        Assert.Equal(ErrorKind.TooManyRequests, result.Error.Kind);
        Assert.Equal(4321, result.Error.RetryAfterSeconds);
    }

    [Fact]
    public void The_reinstate_conflict_is_distinct_from_the_applicant_errors()
    {
        Assert.Equal("shop.reinstate_pending_conflict", ShopApplicationErrors.ReinstateConflict.Code);
        Assert.Equal(ErrorKind.Conflict, ShopApplicationErrors.ReinstateConflict.Kind);
        Assert.NotEqual(ShopApplicationErrors.Pending.Code, ShopApplicationErrors.ReinstateConflict.Code);
    }

    [Fact]
    public void Messages_name_no_counts_times_or_other_users_data()
    {
        var messages = new[]
        {
            ShopApplicationErrors.Pending.Message,
            ShopApplicationErrors.ReinstateConflict.Message,
            ShopApplicationErrors.LimitReached(3600).Message,
        };

        Assert.All(messages, message => Assert.DoesNotContain("3600", message, StringComparison.Ordinal));
        Assert.All(messages, message => Assert.DoesNotMatch(@"\d", message));
    }

    [Fact]
    public void Existing_errors_keep_their_shape_and_equality()
    {
        Assert.Equal(new Error("a", "b", ErrorKind.Conflict), Error.Conflict("a", "b"));
        Assert.Null(Error.Conflict("a", "b").RetryAfterSeconds);
        Assert.Equal(7, Error.TooManyRequests("a", "b", 7).RetryAfterSeconds);
    }
}
