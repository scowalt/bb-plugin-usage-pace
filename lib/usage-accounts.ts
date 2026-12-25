import { z } from "zod";

export const windowKindSchema = z.enum(["five-hour", "daily", "weekly", "custom"]);
export const planSchema = z.object({ id: z.string().min(1), multiplier: z.number().positive().nullable() }).nullable();
export const usageWindowSchema = z.object({
  id: z.string().optional(),
  label: z.string(),
  usedPercent: z.number().finite().nonnegative(),
  resetsAt: z.string().nullable(),
  weekly: z.boolean(),
  kind: windowKindSchema.optional(),
  model: z.string().nullable().optional(),
  savedResetExpiresAt: z.string().nullable().optional(),
  announcedResetAt: z.string().datetime({ offset: true }).optional(),
});
export type UsageWindow = z.infer<typeof usageWindowSchema>;

export const scopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("shared") }),
  z.object({ kind: z.literal("host"), hostId: z.string().min(1), hostName: z.string().min(1) }),
]);
export const sourceSchema = z.object({
  pluginId: z.string(), label: z.string(), resourceId: z.string(), scope: scopeSchema,
});
export const accountSchema = z.object({
  id: z.string(), displayName: z.string(),
  hostId: z.string(), hostName: z.string(),
  logoUrl: z.string().nullable(),
  icon: z.object({ glyph: z.string() }).nullable(),
  iconTint: z.object({ light: z.string(), dark: z.string() }).nullable(),
  status: z.enum(["ok", "not_installed", "unauthenticated", "expired", "error"]),
  message: z.string().nullable(),
  accountEmail: z.string().nullable(), planLabel: z.string().nullable(),
  windows: z.array(usageWindowSchema),
  accountKey: z.string().nullable(),
  sources: z.array(sourceSchema),
  hosts: z.array(z.object({ id: z.string(), name: z.string() })),
  signedOutHosts: z.array(z.object({ id: z.string(), name: z.string(), status: z.enum(["unauthenticated", "expired"]) })).default([]),
  observedAt: z.number().finite().nonnegative().nullable(),
  plan: planSchema,
  accountLabel: z.string(),
  weight: z.number().positive().nullable(),
  stale: z.boolean(),
});
export type UsageAccount = z.infer<typeof accountSchema>;
export type UsageProvider = UsageAccount;

export const isWeeklyLabel = (label: string) => /(week|7\s*[-‑]?\s*day|7d\b|weekly)/iu.test(label);
export const isWeeklyWindow = (window: Pick<UsageWindow, "label" | "kind">) =>
  window.kind === undefined ? isWeeklyLabel(window.label) : window.kind === "weekly";

export function accountId(account: UsageAccount): string {
  return JSON.stringify([account.id, account.accountKey ?? account.sources.map(source => [source.pluginId, source.resourceId])]);
}

type PlanFields = Pick<UsageAccount, "plan" | "planLabel">;

export function currentClaudePlan(fields: PlanFields): PlanFields {
  const id = fields.plan?.id.toLowerCase();
  const multiplier = fields.plan?.multiplier;
  if (id === "ultra" || (id === "max" && multiplier === 20)) return { plan: { id: "ultra", multiplier: 10 }, planLabel: "Ultra" };
  if (id === "max" && multiplier === 5) return { plan: { id: "max", multiplier: 5 }, planLabel: "Max" };
  return fields;
}

const CODEX_SIZED_PLANS: Readonly<Record<string, { multiplier: number; label: string }>> = {
  plus: { multiplier: 1, label: "Plus" },
  prolite: { multiplier: 10, label: "Pro $100" },
  pro: { multiplier: 20, label: "Pro $200" },
};

export function currentCodexPlan(fields: PlanFields): PlanFields {
  const id = fields.plan?.id.toLowerCase();
  const sized = id === undefined ? undefined : CODEX_SIZED_PLANS[id];
  return sized === undefined || fields.plan === null ? fields : { plan: { ...fields.plan, multiplier: sized.multiplier }, planLabel: sized.label };
}

function planWeight(plan: UsageAccount["plan"]): number | null {
  return plan?.multiplier ?? (plan?.id.toLowerCase() === "pro" ? 1 : null);
}

function sizedPlanSource(prior: UsageAccount, account: UsageAccount): UsageAccount {
  const priorSized = planWeight(prior.plan) !== null;
  if (priorSized !== (planWeight(account.plan) !== null)) return priorSized ? prior : account;
  return (account.observedAt ?? -1) > (prior.observedAt ?? -1) ? account : prior;
}

const accountKeyOf = (account: UsageAccount) => account.accountKey === null ? null : JSON.stringify([account.id, account.accountKey]);
const signedOutRow = (account: UsageAccount) => (account.status === "unauthenticated" || account.status === "expired") && account.hosts.length > 0;
const distinctById = <T extends { id: string }>(items: T[]) => items.filter((item, i) => items.findIndex(other => other.id === item.id) === i);

export function mergeAccounts(accounts: UsageAccount[]): UsageAccount[] {
  const merged: UsageAccount[] = [];
  const planSources: UsageAccount[] = [];
  const known = new Map<string, number>();
  const signedIn = new Set(accounts.filter(account => !signedOutRow(account)).map(accountKeyOf));
  const departed = new Map<string, UsageAccount["signedOutHosts"]>();
  for (const account of accounts) {
    const key = accountKeyOf(account);
    if (key !== null && signedOutRow(account) && signedIn.has(key)) {
      departed.set(key, [...departed.get(key) ?? [], ...account.hosts.map(host => ({ ...host, status: account.status as "unauthenticated" | "expired" }))]);
      continue;
    }
    const index = key === null ? undefined : known.get(key);
    if (index === undefined) {
      if (key !== null) known.set(key, merged.length);
      merged.push(account);
      planSources.push(account);
      continue;
    }
    const prior = merged[index]!;
    const healthy = account.status === "ok" && !account.stale;
    const priorHealthy = prior.status === "ok" && !prior.stale;
    const preferAccount = healthy !== priorHealthy ? healthy :
      (account.observedAt ?? -1) > (prior.observedAt ?? -1) ||
      (account.observedAt === prior.observedAt && prior.stale && !account.stale);
    const freshest = preferAccount ? account : prior;
    const sources = [...prior.sources, ...account.sources].filter((source, i, all) =>
      all.findIndex(other => other.pluginId === source.pluginId && other.resourceId === source.resourceId) === i);
    const hosts = distinctById([...prior.hosts, ...account.hosts]);
    const signedOutHosts = distinctById([...prior.signedOutHosts, ...account.signedOutHosts]);
    const errors = [...new Set([prior.message, account.message].filter(Boolean))].join("; ");
    const planSource = sizedPlanSource(planSources[index]!, account);
    planSources[index] = planSource;
    merged[index] = { ...freshest, plan: planSource.plan, planLabel: planSource.planLabel, sources, hosts, signedOutHosts, message: errors || null };
  }
  for (const [key, index] of known) {
    const account = merged[index]!;
    const signedOutHosts = distinctById([...account.signedOutHosts, ...departed.get(key) ?? []])
      .filter(host => !account.hosts.some(other => other.id === host.id));
    if (departed.has(key) || signedOutHosts.length !== account.signedOutHosts.length) merged[index] = { ...account, signedOutHosts };
  }
  return merged.sort((a, b) => a.displayName.localeCompare(b.displayName) || a.accountLabel.localeCompare(b.accountLabel));
}

export function parsePairs(value: string): Map<string, string> {
  const pairs = new Map<string, string>();
  for (const part of value.split(/[,\n]/u)) {
    const at = part.indexOf("=");
    if (at < 1) continue;
    const key = part.slice(0, at).trim().toLowerCase();
    const entry = part.slice(at + 1).trim();
    if (key && entry) pairs.set(key, entry);
  }
  return pairs;
}

export function withAccountSettings(account: UsageAccount, aliases: Map<string, string>, weights: Map<string, string>): UsageAccount {
  const email = account.accountEmail;
  const key = email?.toLowerCase() ?? "";
  const override = Number(weights.get(key));
  const multiplier = planWeight(account.plan);
  return {
    ...account,
    accountLabel: aliases.get(key) ?? email?.split("@")[0] ?? account.accountLabel,
    weight: Number.isFinite(override) && override > 0 ? override : multiplier,
  };
}

export function distinctAccountLabel(account: UsageAccount): string | null {
  const label = account.accountLabel.trim();
  return label.toLowerCase() === account.displayName.trim().toLowerCase() ? null : label || null;
}

export const hasSharedSource = (account: UsageAccount) => account.sources.some(source => source.scope.kind === "shared");
export const onHost = (account: UsageAccount, hostId: string) => account.hosts.some(host => host.id === hostId);
export const signedOutOn = (account: UsageAccount, hostId: string) => account.signedOutHosts.some(host => host.id === hostId);
export const usableOnHost = (account: UsageAccount, hostId: string) =>
  (hasSharedSource(account) || onHost(account, hostId)) && !signedOutOn(account, hostId);
export function signedOutLabel(account: UsageAccount): string | null {
  const phrases = (["unauthenticated", "expired"] as const).flatMap(status => {
    const names = account.signedOutHosts.filter(host => host.status === status).map(host => host.name);
    return names.length === 0 ? [] : [`${status === "expired" ? "login expired" : "signed out"} on ${names.join(", ")}`];
  });
  return phrases.length === 0 ? null : phrases.join(", ");
}
export function accountLocation(account: UsageAccount, scopeHostId?: string | null): string {
  const hosts = scopeHostId === undefined ? account.hosts : account.hosts.filter(host => host.id === scopeHostId);
  return [...new Set(hosts.map(host => host.name))].join(", ") || (hasSharedSource(account) ? "shared" : account.hostName);
}
export function observationTime(account: UsageAccount, fetchedAt: string, now: number): number {
  const time = account.observedAt ?? Date.parse(fetchedAt);
  return Number.isFinite(time) ? Math.min(time, now) : now;
}
export function usageIsStale(account: UsageAccount, now: number): boolean {
  return account.stale || account.observedAt === null || account.windows.some(window => window.resetsAt !== null && Date.parse(window.resetsAt) <= now);
}
export function lastReadDescription(account: UsageAccount, now = Date.now()): string {
  if (account.observedAt === null) return "last successful reading unknown";
  const minutes = Math.floor(Math.max(0, now - account.observedAt) / 60_000);
  return `last read ${minutes < 1 ? "<1m" : minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h`} ago`;
}
export function staleUsageReason(account: UsageAccount, now = Date.now()): string {
  if (account.message) return account.message;
  if (account.windows.some(window => window.resetsAt !== null && Date.parse(window.resetsAt) <= now)) {
    return "Reset passed since last update. Refresh usage.";
  }
  return "Usage unavailable. Refresh to check this account.";
}
