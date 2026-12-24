using FluentValidation;

namespace Cicek.Application.Auth;

/// <summary>Shared limits; aligned with the identity column sizes.</summary>
public static class AuthLimits
{
    public const int EmailMaxLength = 256;

    /// <summary>NIST SP 800-63B style: length over composition rules.</summary>
    public const int PasswordMinLength = 10;

    public const int PasswordMaxLength = 128;

    public const int RefreshTokenMaxLength = 128;
}

/// <summary>Rules for the portal field shared by the authentication requests. A missing or non-matching value is a field error.</summary>
internal static class PortalRules
{
    public const string Message = "Portal must be one of: customer, seller, admin.";

    public const string RegistrationMessage = "Portal must be one of: customer, seller.";

    public static IRuleBuilderOptions<T, string> MustBePortal<T>(this IRuleBuilder<T, string> rule) =>
        rule.Must(value => PortalNames.TryParse(value, out _)).WithMessage(Message);

    public static IRuleBuilderOptions<T, string> MustBeRegistrablePortal<T>(this IRuleBuilder<T, string> rule) =>
        rule.Must(value => PortalNames.TryParse(value, out var portal) && PortalNames.Registrable.Contains(portal))
            .WithMessage(RegistrationMessage);
}

public sealed class RegisterCustomerCommandValidator : AbstractValidator<RegisterCustomerCommand>
{
    public RegisterCustomerCommandValidator()
    {
        RuleFor(x => x.Email).NotEmpty().MaximumLength(AuthLimits.EmailMaxLength).EmailAddress();
        RuleFor(x => x.Password).NotEmpty().MinimumLength(AuthLimits.PasswordMinLength).MaximumLength(AuthLimits.PasswordMaxLength);
        RuleFor(x => x.Portal).MustBeRegistrablePortal();
    }
}

public sealed class LoginCommandValidator : AbstractValidator<LoginCommand>
{
    public LoginCommandValidator()
    {
        RuleFor(x => x.Email).NotEmpty().MaximumLength(AuthLimits.EmailMaxLength);
        RuleFor(x => x.Password).NotEmpty().MaximumLength(AuthLimits.PasswordMaxLength);
        RuleFor(x => x.Portal).MustBePortal();
    }
}

public sealed class RefreshTokensCommandValidator : AbstractValidator<RefreshTokensCommand>
{
    public RefreshTokensCommandValidator()
    {
        RuleFor(x => x.RefreshToken).NotEmpty().MaximumLength(AuthLimits.RefreshTokenMaxLength);
        RuleFor(x => x.Portal).MustBePortal();
    }
}

public sealed class LogoutCommandValidator : AbstractValidator<LogoutCommand>
{
    public LogoutCommandValidator() =>
        RuleFor(x => x.RefreshToken).NotEmpty().MaximumLength(AuthLimits.RefreshTokenMaxLength);
}
