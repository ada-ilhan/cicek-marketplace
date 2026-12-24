import type { Metadata } from "next";
import { PRIVATE_PAGE_ROBOTS } from "@/lib/robots";
import { Suspense } from "react";
import { Card, PageHeader } from "@cicek/ui";
import { AuthForm } from "@/features/auth/AuthForm";
import { getRequestI18n } from "@/lib/i18n/server";
import { portalNavigation } from "@/lib/portal-navigation";
import { serverConfig } from "@/lib/server-config";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getRequestI18n()).messages.auth.loginTitle, robots: PRIVATE_PAGE_ROBOTS };
}

export default async function LoginPage() {
  const { messages } = await getRequestI18n();
  const navigation = portalNavigation(serverConfig());
  return (
    <div className="mx-auto max-w-md">
      <PageHeader title={messages.auth.loginTitle} />
      <Card>
        <Suspense>
          <AuthForm mode="login" homePath={navigation.home} registration={navigation.registration} />
        </Suspense>
      </Card>
    </div>
  );
}
