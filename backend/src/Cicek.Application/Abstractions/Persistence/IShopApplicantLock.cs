namespace Cicek.Application.Abstractions.Persistence;

/// <summary>
/// Serialises everything that can put a shop of one applicant into the approval queue (a new application, a resubmission, an
/// administrator reinstating a never-approved shop), so the "at most one pending application" and rolling-quota checks cannot be
/// raced past by concurrent requests of the same applicant. Different applicants never wait for each other. It is the first
/// lock of such a transaction and is held until the caller's transaction ends; shop rows are only locked after it, and nothing
/// that holds a shop row ever waits for it, so it cannot take part in a deadlock cycle. It guards only code that takes it: a
/// writer that does not (for example a hand-written SQL statement) is not stopped by it.
/// </summary>
public interface IShopApplicantLock
{
    /// <summary>
    /// Waits for (and then holds) the applicant's lock. Requires an open READ COMMITTED transaction (checked, fails closed).
    /// The wait is bounded; expiry is reported as transient contention and nothing is written.
    /// </summary>
    Task LockAsync(Guid applicantUserId, CancellationToken cancellationToken);
}
