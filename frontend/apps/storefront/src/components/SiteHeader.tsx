import type { Messages } from "@/lib/i18n/messages";
import { brandName, portalLabel } from "@/lib/brand";
import type { PortalNavigation } from "@/lib/portal-navigation";
import { BrandMark } from "./BrandMark";
import { PortalBar } from "./PortalBar";
import { SiteNav } from "./SiteNav";

/**
 * The page header of the portal this deployment serves. The variant comes only from `navigation.portal`, which the root
 * layout derives from the validated server configuration (never from the Host header, the URL or a cookie).
 */
export function SiteHeader({
  messages,
  signedIn,
  navigation,
}: {
  messages: Messages;
  signedIn: boolean;
  navigation: PortalNavigation;
}) {
  const brand = <BrandMark name={brandName(messages)} label={portalLabel(messages, navigation.portal)} />;
  return (
    <header className="border-b border-border bg-surface">
      {navigation.portal === "customer" ? (
        <SiteNav signedIn={signedIn} navigation={navigation} brand={brand} />
      ) : (
        <PortalBar signedIn={signedIn} navigation={navigation} brand={brand} />
      )}
    </header>
  );
}
