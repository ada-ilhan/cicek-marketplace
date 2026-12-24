"use client";

import { QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import { I18nProvider } from "@/lib/i18n/I18nProvider";
import { createAppQueryClient, resetOnRestoredPage } from "@/lib/query-client";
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

  return (
    <I18nProvider locale={locale} messages={messages}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </I18nProvider>
  );
}
