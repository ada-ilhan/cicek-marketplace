import type { Metadata } from "next";
import type { Messages } from "@/lib/i18n/messages";
import { portalRobots } from "@/lib/robots";
import type { Portal } from "@/lib/server-config";

/**
 * Display branding: the commercial name and (later) the logo shown to people. It is deliberately separate from technical
 * identifiers (cookie names, token audiences, package scopes, service and database names), which never change with branding.
 *
 * The name is localized text (`messages.brand`); the final name arrives with the approved visual identity and replaces those
 * strings only. Pure functions of their arguments: nothing here reads configuration, cookies or the request.
 */

export interface BrandLogo {
  /** A static asset bundled with the application (never a remote or user-supplied URL). */
  readonly src: string;
  readonly width: number;
  readonly height: number;
}

/**
 * The approved logo. None has been supplied yet, so the name is shown as text. When the approved assets exist, set this to the
 * bundled file (and add the favicon through Next.js's `app/icon` file convention); nothing else needs to change.
 */
export const BRAND_LOGO: BrandLogo | null = null;

export function brandName(messages: Messages): string {
  return messages.brand;
}

/** The visible label of a portal that is not the customer storefront, else null. */
export function portalLabel(messages: Messages, portal: Portal): string | null {
  if (portal === "seller") return messages.nav.portalSeller;
  if (portal === "admin") return messages.nav.portalAdmin;
  return null;
}

/**
 * Document title and indexing for the root layout: "Page · Name" on the storefront, "Page · Name · Portal" on the seller and
 * administrator portals. Page titles come from each page's own (localized) metadata.
 */
export function rootMetadata(messages: Messages, portal: Portal): Metadata {
  const name = brandName(messages);
  const label = portalLabel(messages, portal);
  const suffix = label ? `${name} · ${label}` : name;
  const robots = portalRobots(portal);
  return {
    title: { default: suffix, template: `%s · ${suffix}` },
    description: messages.home.subtitle,
    applicationName: name,
    ...(robots ? { robots } : {}),
  };
}
