import type { Metadata } from "next";
import { cookies } from "next/headers";
import type { ReactNode } from "react";
import { rootMetadata } from "@/lib/brand";
import { getRequestI18n } from "@/lib/i18n/server";
import { portalNavigation } from "@/lib/portal-navigation";
import { serverConfig } from "@/lib/server-config";
import { readSessionTokens } from "@/lib/session";
import { SessionNotice } from "@/features/session/SessionNotice";
import { SiteFooter } from "@/components/SiteFooter";
import { SiteHeader } from "@/components/SiteHeader";
import { Providers } from "./providers";
import "./globals.css";

export async function generateMetadata(): Promise<Metadata> {
  const { messages } = await getRequestI18n();
  // The portal comes from the validated server configuration only. Seller and administrator pages inherit "noindex".
  return rootMetadata(messages, serverConfig().portal);
}

export default async function RootLayout({ children }: { children: ReactNode }) {
  const { locale, messages } = await getRequestI18n();
  // Presence of the HttpOnly refresh cookie only drives navigation; the API authorizes every request.
  const config = serverConfig();
  const signedIn = Boolean(readSessionTokens(await cookies(), config).refreshToken);
  const navigation = portalNavigation(config);

  return (
    <html lang={locale}>
      <body className="flex min-h-dvh flex-col font-sans antialiased">
        <a
          href="#main"
          className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-50 focus:rounded-control focus:bg-surface focus:px-3 focus:py-2 focus:outline focus:outline-2 focus:outline-focus"
        >
          {messages.nav.skipToContent}
        </a>
        <Providers locale={locale} messages={messages}>
          <SiteHeader messages={messages} signedIn={signedIn} navigation={navigation} />
          <SessionNotice />
          <main
            id="main"
            tabIndex={-1}
            className="mx-auto w-full max-w-5xl flex-1 px-4 py-8 focus:outline-none sm:py-10"
          >
            {children}
          </main>
          <SiteFooter messages={messages} signedIn={signedIn} navigation={navigation} />
        </Providers>
      </body>
    </html>
  );
}
