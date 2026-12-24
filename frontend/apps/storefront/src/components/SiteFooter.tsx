import Link from "next/link";
import { brandName } from "@/lib/brand";
import type { Messages } from "@/lib/i18n/messages";
import type { PortalNavigation } from "@/lib/portal-navigation";

/** Site footer: sitemap-style links that exist in the app, plus the copyright line. No invented company details. */
export function SiteFooter({
  messages,
  signedIn,
  navigation,
}: {
  messages: Messages;
  signedIn: boolean;
  navigation: PortalNavigation;
}) {
  const link = "inline-block py-1 text-ink-600 hover:text-brand-700 hover:underline";
  const name = brandName(messages);
  const copyright = `© ${new Date().getUTCFullYear()} ${name}. ${messages.footer.rights}`;

  // The seller and administrator portals have no storefront sitemap: a compact footer without extra landmarks.
  if (navigation.portal !== "customer") {
    return (
      <footer className="border-t border-border bg-surface">
        <p className="mx-auto max-w-5xl px-4 py-4 text-sm text-ink-600">{copyright}</p>
      </footer>
    );
  }

  return (
    <footer className="border-t border-border bg-surface">
      <div className="mx-auto grid max-w-5xl gap-8 px-4 py-10 sm:grid-cols-2 lg:grid-cols-4">
        <div className="lg:col-span-1">
          <p className="font-display text-xl font-bold text-brand-700">{name}</p>
          <p className="mt-2 text-sm text-ink-600">{messages.home.subtitle}</p>
        </div>
        {navigation.customerPages && (
          <nav aria-label={messages.footer.explore}>
            <h2 className="mb-3 text-sm font-semibold text-ink-900">{messages.footer.explore}</h2>
            <ul className="flex flex-col gap-2 text-sm">
              <li>
                <Link href="/products" className={link}>
                  {messages.market.nav.products}
                </Link>
              </li>
              <li>
                <Link href="/shops" className={link}>
                  {messages.market.nav.shops}
                </Link>
              </li>
            </ul>
          </nav>
        )}
        {(!signedIn || navigation.customerPages) && (
          <nav aria-label={messages.footer.account}>
            <h2 className="mb-3 text-sm font-semibold text-ink-900">{messages.footer.account}</h2>
            <ul className="flex flex-col gap-2 text-sm">
              {signedIn ? (
                navigation.customerPages && (
                  <>
                    <li>
                      <Link href="/account" className={link}>
                        {messages.nav.account}
                      </Link>
                    </li>
                    <li>
                      <Link href="/account/orders" className={link}>
                        {messages.market.nav.orders}
                      </Link>
                    </li>
                  </>
                )
              ) : (
                <>
                  <li>
                    <Link href="/login" className={link}>
                      {messages.nav.signIn}
                    </Link>
                  </li>
                  {navigation.registration && (
                    <li>
                      <Link href="/register" className={link}>
                        {messages.nav.register}
                      </Link>
                    </li>
                  )}
                </>
              )}
            </ul>
          </nav>
        )}
        {navigation.sellerHref && (
          <nav aria-label={messages.footer.florists}>
            <h2 className="mb-3 text-sm font-semibold text-ink-900">{messages.footer.florists}</h2>
            <ul className="flex flex-col gap-2 text-sm">
              <li>
                <Link href={navigation.sellerHref} className={link}>
                  {signedIn ? messages.market.nav.seller : messages.footer.becomeFlorist}
                </Link>
              </li>
            </ul>
          </nav>
        )}
      </div>
      <p className="border-t border-border px-4 py-4 text-center text-sm text-ink-600">{copyright}</p>
    </footer>
  );
}
