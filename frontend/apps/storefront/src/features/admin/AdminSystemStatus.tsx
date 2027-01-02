"use client";

import type { SystemStatus } from "@cicek/api-client";
import { Alert, Badge, Card, ErrorState, PageHeader, Spinner } from "@cicek/ui";
import { useQuery } from "@tanstack/react-query";
import { bffFetch } from "@/lib/bff-client";
import { formatDateTime } from "@/lib/format";
import { useI18n } from "@/lib/i18n/I18nProvider";

/**
 * Read-only view of the existing operator status endpoint (database reachability and migrations). The overall verdict is
 * only ever "ready" when the data was loaded and shows a reachable database without pending migrations: a failed request
 * is shown as unavailable, never as healthy. The endpoint carries no connection details; only its fields are shown.
 */
export function AdminSystemStatus() {
  const { messages } = useI18n();
  const t = messages.admin.system;
  const common = messages.market.common;
  const status = useQuery({
    queryKey: ["admin", "system-status"],
    queryFn: () => bffFetch<SystemStatus>("/api/bff/v1/admin/system/status"),
  });

  return (
    <div className="flex flex-col gap-4">
      <PageHeader title={t.title} description={t.intro} />
      {status.isPending ? (
        <Spinner label={common.loading} />
      ) : status.isError ? (
        <div className="flex flex-col gap-3">
          <Alert tone="warning">{t.unavailable}</Alert>
          <ErrorState
            title={common.loadError}
            onRetry={() => void status.refetch()}
            retryLabel={common.retry}
          />
        </div>
      ) : (
        <StatusBody data={status.data} />
      )}
    </div>
  );
}

function StatusBody({ data }: { data: SystemStatus }) {
  const { messages } = useI18n();
  const t = messages.admin.system;
  const db = data.database;
  const ready = db.isReachable && db.pendingMigrations.length === 0;
  return (
    <div className="flex flex-col gap-4">
      <Alert tone={ready ? "success" : "warning"}>{ready ? t.healthy : t.attention}</Alert>
      <Card className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-lg font-semibold">{t.database}</h2>
          <Badge tone={db.isReachable ? "success" : "danger"}>
            {db.isReachable ? t.reachable : t.unreachable}
          </Badge>
        </div>
        <dl className="grid gap-2 text-sm sm:grid-cols-[14rem_1fr]">
          {db.appliedMigrationCount !== null && db.appliedMigrationCount !== undefined ? (
            <>
              <dt className="text-ink-600">{t.applied}</dt>
              <dd>{db.appliedMigrationCount}</dd>
            </>
          ) : null}
          {db.latestAppliedMigration ? (
            <>
              <dt className="text-ink-600">{t.latest}</dt>
              <dd className="break-all">{db.latestAppliedMigration}</dd>
            </>
          ) : null}
          <dt className="text-ink-600">{t.pending}</dt>
          <dd>
            {db.pendingMigrations.length === 0 ? (
              t.noPending
            ) : (
              <ul className="list-disc pl-5">
                {db.pendingMigrations.map((name) => (
                  <li key={name} className="break-all">
                    {name}
                  </li>
                ))}
              </ul>
            )}
          </dd>
          {db.failureCode ? (
            <>
              <dt className="text-ink-600">{t.failureCode}</dt>
              <dd className="break-all">{db.failureCode}</dd>
            </>
          ) : null}
          <dt className="text-ink-600">{t.serverTime}</dt>
          <dd>{formatDateTime(data.serverTimeUtc, messages.market.intlLocale)}</dd>
        </dl>
        {db.pendingMigrations.length > 0 ? <Alert tone="warning">{t.pendingWarning}</Alert> : null}
      </Card>
    </div>
  );
}
