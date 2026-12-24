using Cicek.Api.Middleware;
using Cicek.Application.Auth;
using Cicek.Application.Ordering;

namespace Cicek.Api.Tests;

public sealed class NullCharacterGuardTests
{
    [Fact]
    public void Plain_ordinary_and_unicode_text_is_accepted()
    {
        var request = new RegisterCustomerCommand("əhməd.şəkərçi@nümunə.az", "Çiçək-Ğüöıİ 🌸 with \t tab and \n newline", "customer");

        Assert.Empty(NullCharacterGuard.FindIn(request));
        Assert.False(NullCharacterGuard.Contains("Gül \u0001 \uFFFD \u200B"));
        Assert.False(NullCharacterGuard.Contains(null));
        Assert.False(NullCharacterGuard.Contains(string.Empty));
    }

    [Fact]
    public void A_null_character_is_found_in_the_property_that_holds_it()
    {
        var request = new LoginCommand("a\0b@example.com", "fine", "customer");

        Assert.Equal(["email"], NullCharacterGuard.FindIn(request));
    }

    [Fact]
    public void Collections_are_walked_with_indexed_paths()
    {
        Assert.Equal(["[1]"], NullCharacterGuard.FindIn(new[] { "a", "b\0" }));
        Assert.Empty(NullCharacterGuard.FindIn(new[] { "a", "b" }));
    }

    [Fact]
    public void Every_text_field_of_a_nested_production_request_is_scanned()
    {
        var request = new CheckoutRequest("Ana\0", "+994500000000", "Bakı küç. 1", "Nərimanov", "Bakı", null, new DateOnly(2027, 1, 1), "Hədiyyə\0");

        Assert.Equal(["recipientName", "giftMessage"], NullCharacterGuard.FindIn(request));
    }

    [Fact]
    public void Input_nested_too_deeply_to_inspect_is_refused_instead_of_passed_unchecked()
    {
        object nested = "harmless";
        for (var i = 0; i < 10; i++)
        {
            nested = new List<object> { nested };
        }

        Assert.NotEmpty(NullCharacterGuard.FindIn(nested));
    }
}
