import { gte } from "drizzle-orm";

import {
  providerCredentials,
  providerDailyStats,
  providerDefinitions,
  providerInstances,
  searchRequests,
  type Database
} from "@searchhub/database";

function countByStatus(rows: readonly { status: string }[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.status, (counts.get(row.status) ?? 0) + 1);
  return counts;
}

export async function renderPrometheusMetrics(database: Database): Promise<string> {
  const now = new Date();
  const searchStatuses = await database
    .select({ status: searchRequests.status })
    .from(searchRequests)
    .where(gte(searchRequests.createdAt, new Date(now.getTime() - 24 * 60 * 60 * 1_000)));
  const credentialStatuses = await database
    .select({ status: providerCredentials.status })
    .from(providerCredentials);
  const definitions = await database
    .select({ code: providerDefinitions.code })
    .from(providerDefinitions);
  const instances = await database
    .select({
      id: providerInstances.id,
      providerCode: providerInstances.providerCode
    })
    .from(providerInstances);
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1_000)
    .toISOString()
    .slice(0, 10);
  const stats = await database
    .select({
      providerInstanceId: providerDailyStats.providerInstanceId,
      requestCount: providerDailyStats.requestCount,
      successCount: providerDailyStats.successCount,
      failureCount: providerDailyStats.failureCount
    })
    .from(providerDailyStats)
    .where(gte(providerDailyStats.statDate, thirtyDaysAgo));

  const instanceToProvider = new Map(
    instances.map((instance) => [instance.id, instance.providerCode])
  );
  const providerTotals = new Map(
    definitions.map((definition) => [definition.code, { requests: 0, success: 0, failures: 0 }])
  );
  for (const stat of stats) {
    const code = instanceToProvider.get(stat.providerInstanceId);
    if (!code) continue;
    const totals = providerTotals.get(code);
    if (!totals) continue;
    totals.requests += stat.requestCount;
    totals.success += stat.successCount;
    totals.failures += stat.failureCount;
  }

  const lines = [
    "# HELP searchhub_search_requests_24h Search requests in the last 24 hours by status.",
    "# TYPE searchhub_search_requests_24h gauge"
  ];
  for (const [status, count] of countByStatus(searchStatuses))
    lines.push(`searchhub_search_requests_24h{status="${status}"} ${count}`);
  lines.push(
    "# HELP searchhub_provider_requests_30d Provider attempts over up to 30 daily aggregate rows.",
    "# TYPE searchhub_provider_requests_30d gauge"
  );
  for (const [provider, totals] of providerTotals) {
    lines.push(`searchhub_provider_requests_30d{provider="${provider}"} ${totals.requests}`);
    lines.push(`searchhub_provider_successes_30d{provider="${provider}"} ${totals.success}`);
    lines.push(`searchhub_provider_failures_30d{provider="${provider}"} ${totals.failures}`);
  }
  lines.push(
    "# HELP searchhub_credentials Credentials by state.",
    "# TYPE searchhub_credentials gauge"
  );
  for (const [status, count] of countByStatus(credentialStatuses))
    lines.push(`searchhub_credentials{status="${status}"} ${count}`);
  return `${lines.join("\n")}\n`;
}
