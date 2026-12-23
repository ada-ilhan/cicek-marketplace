using Cicek.SharedKernel.Domain;

namespace Cicek.Domain.Shops;

/// <summary>How a submission entered the approval queue.</summary>
public enum ShopSubmissionKind
{
    /// <summary>A new shop application.</summary>
    Application,

    /// <summary>The owner sent a rejected application back to review.</summary>
    Resubmission,
}

/// <summary>
/// One successful submission of a shop to the administrators' approval queue, made by the authenticated applicant. It is the
/// only record of resubmissions (a shop row keeps just its latest state) and the input of the rolling submission quota
/// (<see cref="ShopApplicationPolicy"/>). Append-only: the runtime database role can only INSERT and SELECT this table.
/// Administrator reinstatement of a suspended shop is not a user submission and never writes a row.
/// </summary>
public sealed class ShopSubmission
{
    public ShopSubmission(Guid applicantUserId, Guid shopId, ShopSubmissionKind kind, DateTimeOffset submittedAt)
    {
        if (applicantUserId == Guid.Empty || shopId == Guid.Empty)
        {
            throw new DomainException("shop.submission_invalid", "A submission needs an applicant and a shop.");
        }

        Id = Guid.CreateVersion7();
        ApplicantUserId = applicantUserId;
        ShopId = shopId;
        Kind = kind;
        SubmittedAt = submittedAt;
    }

    private ShopSubmission()
    {
    }

    public Guid Id { get; private set; }

    public Guid ApplicantUserId { get; private set; }

    public Guid ShopId { get; private set; }

    public ShopSubmissionKind Kind { get; private set; }

    public DateTimeOffset SubmittedAt { get; private set; }
}
