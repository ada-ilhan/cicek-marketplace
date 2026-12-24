import Link from "next/link";
import { BRAND_LOGO, type BrandLogo } from "@/lib/brand";

/**
 * The site's identity link: the localized display name as text until an approved logo exists (`BRAND_LOGO` in lib/brand.ts),
 * then the logo beside the name. The name stays visible text, so the logo is decorative (empty alt) and nothing is announced
 * twice. `label` names a non-storefront portal (seller or administration) so the portals are told apart at a glance.
 */
export function BrandMark({
  name,
  label,
  logo = BRAND_LOGO,
}: {
  name: string;
  label?: string | null;
  logo?: BrandLogo | null;
}) {
  return (
    <Link
      href="/"
      className="inline-flex min-h-11 min-w-0 flex-wrap items-center gap-x-2 rounded-control font-display text-xl font-bold text-brand-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
    >
      {logo ? (
        // eslint-disable-next-line @next/next/no-img-element -- a static bundled asset, decorative next to the visible name
        <img src={logo.src} width={logo.width} height={logo.height} alt="" />
      ) : null}
      <span>{name}</span>
      {label ? (
        <span className="rounded-full bg-ink-100 px-2.5 py-0.5 text-xs font-semibold text-ink-900">
          {label}
        </span>
      ) : null}
    </Link>
  );
}
