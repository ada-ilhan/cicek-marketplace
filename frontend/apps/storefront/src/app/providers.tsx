"use client";

import { QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import { I18nProvider } from "@/lib/i18n/I18nProvider";
import { createAppQueryClient, endClientSession, resetOnRestoredPage } from "@/lib/query-client";
import { listenForSessionChange } from "@/lib/session-signal";
import type { Locale, Messages } from "@/lib/i18n/messages";

export function Providers({
  locale,
  messages,
  children,
}: {
  locale: Locale;
  messages: Messages;
  children: ReactNode;
}) {
  const [queryClient] = useState(createAppQueryClient);
  useEffect(() => resetOnRestoredPage(queryClient, window), [queryClient]);
  // Another tab signed in, signed out or lost the session: what this tab cached belongs to the session that was.
  useEffect(() => listenForSessionChange(() => void endClientSession(queryClient)), [queryClient]);

  return (
    <I18nProvider locale={locale} messages={messages}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </I18nProvider>
  );
}
