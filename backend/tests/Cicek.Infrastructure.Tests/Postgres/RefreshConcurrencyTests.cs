using Cicek.Application.Abstractions.Identity;
using Cicek.Application.Auth;
using Cicek.Domain.Identity;
using Cicek.Infrastructure.Persistence;
using Cicek.SharedKernel.Results;
using Cicek.Tests.Shared;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;

namespace Cicek.Infrastructure.Tests.Postgres;

/// <summary>
/// Refresh and logout interleaved on a real database. The order of reads and writes is forced (not left to timing):
/// one request pauses at a chosen point while another one commits on its own connection.
/// </summary>
[Collection(PostgresCollection.Name)]
public sealed class RefreshConcurrencyTests(PostgresTestDatabase database)
{
    private static readonly IOptions<RefreshTokenOptions> TokenOptions = Options.Create(new RefreshTokenOptions());

    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    [Fact]
    public async Task The_loser_of_a_rotation_race_is_superseded_and_the_winner_stays_signed_in()
    {
        database.SkipIfUnavailable();
        await using var services = Services();
        var user = await CustomerAsync(services);
        var token = await SignInAsync(services, user);
        Result<AuthSessionDto>? winner = null;

        var loser = await RefreshAsync(services, token, beforeSave: async () => winner = await RefreshAsync(services, token));

        Assert.True(winner!.IsSuccess);
        Assert.Equal(AuthErrors.RefreshSuperseded, loser.Error);
        Assert.Equal(1, await UsableSessionsAsync(services, user));
        Assert.True((await RefreshAsync(services, winner.Value.RefreshToken)).IsSuccess);
    }

    [Fact]
    public async Task Presenting_a_consumed_token_later_still_revokes_the_family_but_no_other_session()
    {
        database.SkipIfUnavailable();
        await using var services = Services();
        var user = await CustomerAsync(services);
        var token = await SignInAsync(services, user);
        var otherDevice = await SignInAsync(services, user);
        var rotated = await RefreshAsync(services, token);

        var replay = await RefreshAsync(services, token);

        Assert.Equal(AuthErrors.InvalidRefreshToken, replay.Error);
        Assert.Equal(AuthErrors.InvalidRefreshToken, (await RefreshAsync(services, rotated.Value.RefreshToken)).Error);
        Assert.True((await RefreshAsync(services, otherDevice)).IsSuccess);
    }

    [Fact]
    public async Task A_logout_committed_during_a_refresh_leaves_nothing_usable()
    {
        database.SkipIfUnavailable();
        await using var services = Services();
        var user = await CustomerAsync(services);
        var token = await SignInAsync(services, user);

        var refresh = await RefreshAsync(services, token, beforeSave: () => LogoutAsync(services, token));

        Assert.Equal(AuthErrors.InvalidRefreshToken, refresh.Error);
        Assert.Equal(0, await UsableSessionsAsync(services, user));
    }

    [Fact]
    public async Task A_rotation_committed_during_a_logout_is_revoked_too()
    {
        database.SkipIfUnavailable();
        await using var services = Services();
        var user = await CustomerAsync(services);
        var token = await SignInAsync(services, user);
        Result<AuthSessionDto>? refresh = null;

        await LogoutAsync(services, token, afterList: async () => refresh = await RefreshAsync(services, token));

        Assert.True(refresh!.IsSuccess);
        Assert.Equal(0, await UsableSessionsAsync(services, user));
        Assert.Equal(AuthErrors.InvalidRefreshToken, (await RefreshAsync(services, refresh.Value.RefreshToken)).Error);
    }

    private ServiceProvider Services() => PostgresTestDatabase.CreateServices(database.RequiredSettings.AppConfiguration());

    private static async Task<UserAccount> CustomerAsync(ServiceProvider services)
    {
        await using var scope = services.CreateAsyncScope();
        var accounts = scope.ServiceProvider.GetRequiredService<IUserAccounts>();
        var created = await accounts.CreateCustomerAsync($"refresh.{Guid.NewGuid():N}@example.com", "correct-horse-battery", Ct);
        Assert.True(created.IsSuccess);
        return created.Value;
    }

    private static async Task<string> SignInAsync(ServiceProvider services, UserAccount user)
    {
        await using var scope = services.CreateAsyncScope();
        var store = scope.ServiceProvider.GetRequiredService<IRefreshSessionStore>();
        return (await Issuer(store).StartAsync(user, Ct)).RefreshToken;
    }

    private static async Task<Result<AuthSessionDto>> RefreshAsync(ServiceProvider services, string token, Func<Task>? beforeSave = null)
    {
        await using var scope = services.CreateAsyncScope();
        var store = new InterleavingStore(scope.ServiceProvider.GetRequiredService<IRefreshSessionStore>(), beforeSave: beforeSave);
        var handler = new RefreshTokensHandler(
            store,
            scope.ServiceProvider.GetRequiredService<IUserAccounts>(),
            Issuer(store),
            TimeProvider.System,
            TokenOptions,
            NullLogger<RefreshTokensHandler>.Instance);
        return await handler.HandleAsync(new RefreshTokensCommand(token), Ct);
    }

    private static async Task LogoutAsync(ServiceProvider services, string token, Func<Task>? afterList = null)
    {
        await using var scope = services.CreateAsyncScope();
        var store = new InterleavingStore(scope.ServiceProvider.GetRequiredService<IRefreshSessionStore>(), afterList: afterList);
        await new LogoutHandler(store, TimeProvider.System).HandleAsync(new LogoutCommand(token), Ct);
    }

    private static async Task<int> UsableSessionsAsync(ServiceProvider services, UserAccount user)
    {
        await using var scope = services.CreateAsyncScope();
        return await scope.ServiceProvider.GetRequiredService<AppDbContext>().RefreshSessions
            .CountAsync(s => s.UserId == user.Id && s.RevokedAt == null, Ct);
    }

    private static AuthSessionIssuer Issuer(IRefreshSessionStore store) => new(new StubTokenIssuer(), store, TimeProvider.System, TokenOptions);

    private sealed class StubTokenIssuer : IAccessTokenIssuer
    {
        public AccessToken Issue(UserAccount account) => new("access", DateTimeOffset.UtcNow.AddMinutes(10));
    }

    /// <summary>The real store, with one pause after reading a family or before writing.</summary>
    private sealed class InterleavingStore(IRefreshSessionStore inner, Func<Task>? afterList = null, Func<Task>? beforeSave = null)
        : IRefreshSessionStore
    {
        private Func<Task>? _afterList = afterList;
        private Func<Task>? _beforeSave = beforeSave;

        public Task<RefreshSession?> FindByTokenHashAsync(string tokenHash, CancellationToken cancellationToken) =>
            inner.FindByTokenHashAsync(tokenHash, cancellationToken);

        public async Task<IReadOnlyList<RefreshSession>> ListUnrevokedInFamilyAsync(Guid familyId, CancellationToken cancellationToken)
        {
            var members = await inner.ListUnrevokedInFamilyAsync(familyId, cancellationToken);
            var pause = _afterList;
            _afterList = null;
            if (pause is not null)
            {
                await pause();
            }

            return members;
        }

        public void Add(RefreshSession session) => inner.Add(session);

        public async Task SaveChangesAsync(CancellationToken cancellationToken)
        {
            var pause = _beforeSave;
            _beforeSave = null;
            if (pause is not null)
            {
                await pause();
            }

            await inner.SaveChangesAsync(cancellationToken);
        }
    }
}
