import type { Metadata } from "next";
import { PRIVATE_PAGE_ROBOTS } from "@/lib/robots";
import { Suspense } from "react";
import { Card, PageHeader } from "@cicek/ui";
import { AuthForm } from "@/features/auth/AuthForm";
import { getRequestI18n } from "@/lib/i18n/server";
import { requirePortal } from "@/lib/portal-page-guard";
import { portalHome } from "@/lib/portal-policy";
import { serverConfig } from "@/lib/server-config";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getRequestI18n()).messages.auth.registerTitle, robots: PRIVATE_PAGE_ROBOTS };
}

export default async function RegisterPage() {
  requirePortal("customer", "seller"); // the administrator portal has no registration
  const { messages } = await getRequestI18n();
  return (
    <div className="mx-auto max-w-md">
      <PageHeader title={messages.auth.registerTitle} />
      <Card>
        <Suspense>
          <AuthForm mode="register" homePath={portalHome(serverConfig().portal)} />
        </Suspense>
      </Card>
    </div>
  );
}
