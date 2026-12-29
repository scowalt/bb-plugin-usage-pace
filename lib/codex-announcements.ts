import { z } from "zod";
import { isWeeklyWindow, type UsageAccount } from "./usage-accounts";

const HOUR = 3_600_000;
const WEEK = 168 * HOUR;
const instant = z.string().datetime({ offset: true });
const source = z.string().regex(/^https:\/\/x\.com\/thsottiaux\/status\/\d+$/u);
const noticeSchema = z.object({
  eventId: z.string().min(1).max(160),
  revision: z.number().int().positive(),
  expectedAt: instant,
  sourceUrl: source,
  firstSeenAt: z.number().finite(),
});
export const reportSchema = z.object({
  dataAsOf: instant, notice: noticeSchema.nullable(), withdrawnDeadlines: z.array(z.number()).optional(),
  firstSeenByDeadline: z.record(z.string(), z.number().finite()).optional(),
});
export type ResetReport = z.infer<typeof reportSchema>;
const event = noticeSchema.omit({ firstSeenAt: true }).extend({
  lifecycle: z.literal("scheduled"),
  verificationStatus: z.literal("primary_verified"),
  resetType: z.literal("automatic_global"),
  affectedPlans: z.array(z.string()).length(0),
  evidence: z.array(z.unknown()),
});
const evidence = z.object({
  tier: z.literal("primary"), verificationStatus: z.literal("primary_verified"),
  role: z.enum(["announcement", "timing_update"]), sourceUrl: source, publishedAt: instant,
});
const feed = z.object({ schemaVersion: z.literal("1.0"), dataAsOf: instant, events: z.array(z.unknown()) });
const revision = z.object({ eventId: z.string(), revision: z.number().int(), lifecycle: z.unknown() });
const ended = z.enum(["confirmed", "rolling_out", "expired_unconfirmed", "cancelled", "canceled", "completed", "withdrawn", "retracted"]);
const timedEvent = z.object({ eventId: z.string(), expectedAt: instant });
const codexResets = z.object({ data: z.object({ scheduled_reset: z.unknown() }), meta: z.object({ generated_at: instant }) });
const scheduledReset = z.object({
  id: z.string().min(1).max(100), status: z.literal("scheduled"), reset_type: z.literal("regular"),
  announced_at: instant, scheduled_for: instant, source: z.object({ url: source }),
});
const PROPAGATION_MS = 15 * 60_000;

function upcoming(deadline: number, now: number): boolean {
  return deadline > now && deadline <= now + WEEK;
}

function noticeFor(deadline: number, ...reports: (ResetReport | null)[]): ResetReport["notice"] {
  return reports.find(report => report?.notice && Date.parse(report.notice.expectedAt) === deadline)?.notice ?? null;
}

function priorObservations(reports: readonly (ResetReport | null)[], now: number) {
  const seen: Record<string, number> = {};
  function remember(deadline: number, time: number) {
    if (deadline > now) seen[deadline] = Math.min(seen[deadline] ?? time, time);
  }
  for (const report of reports) {
    for (const [deadline, time] of Object.entries(report?.firstSeenByDeadline ?? {})) remember(Number(deadline), time);
    if (report?.notice) remember(Date.parse(report.notice.expectedAt), report.notice.firstSeenAt);
  }
  return seen;
}

export function freshReport(report: Pick<ResetReport, "dataAsOf">, now: number): boolean {
  const age = now - Date.parse(report.dataAsOf);
  return age >= -60_000 && age < 2 * HOUR;
}

export function readResetFeed(body: unknown, previous: ResetReport | null, now: number, backup: ResetReport | null = null): ResetReport {
  const { dataAsOf, events } = feed.parse(body);
  const checked = Date.parse(dataAsOf);
  if (!freshReport({ dataAsOf }, now) || (previous && checked < Date.parse(previous.dataAsOf))) {
    throw new Error("Stale NextReset feed");
  }
  const latest = new Map<string, z.infer<typeof revision>>();
  for (const row of events) {
    const parsed = revision.safeParse(row);
    if (!parsed.success) continue;
    const current = parsed.data;
    if (current.revision > (latest.get(current.eventId)?.revision ?? 0)) latest.set(current.eventId, current);
  }
  const withdrawn = new Set(previous?.withdrawnDeadlines?.filter(deadline => deadline > now));
  const seen = priorObservations([previous, backup], now);
  let notice: ResetReport["notice"] = null;
  for (const row of events) {
    const timed = timedEvent.safeParse(row);
    if (!timed.success) continue;
    const current = latest.get(timed.data.eventId);
    const deadline = Date.parse(timed.data.expectedAt);
    if (!current || !upcoming(deadline, now)) continue;
    if (ended.safeParse(current.lifecycle).success) {
      withdrawn.add(deadline);
      continue;
    }
    const parsed = event.safeParse(row);
    if (!parsed.success) continue;
    const { eventId, revision, expectedAt, sourceUrl, evidence: posts } = parsed.data;
    if (revision !== current.revision) continue;
    const announcement = posts.map(post => evidence.safeParse(post).data)
      .find(post => post?.sourceUrl === sourceUrl && Date.parse(post.publishedAt) <= checked);
    if (!announcement) continue;
    const prior = previous?.notice;
    if (prior?.eventId === eventId && prior.revision > revision) throw new Error("Older NextReset revision");
    if (!notice || deadline < Date.parse(notice.expectedAt)) {
      const sighted = prior?.eventId === eventId ? prior.firstSeenAt
        : prior && Date.parse(prior.expectedAt) === deadline ? checked : seen[deadline] ?? checked;
      const firstSeenAt = Math.min(sighted, Date.parse(announcement.publishedAt) + PROPAGATION_MS);
      notice = { eventId, revision, expectedAt, sourceUrl, firstSeenAt };
    }
  }
  if (previous?.notice) {
    const prior = Date.parse(previous.notice.expectedAt);
    if (prior > now) withdrawn.add(prior);
  }
  if (notice) {
    withdrawn.delete(Date.parse(notice.expectedAt));
    delete seen[Date.parse(notice.expectedAt)];
  }
  const report: ResetReport = { dataAsOf, notice };
  if (withdrawn.size) report.withdrawnDeadlines = [...withdrawn];
  if (Object.keys(seen).length) report.firstSeenByDeadline = seen;
  return report;
}

export function readCodexResets(body: unknown, known: readonly (ResetReport | null)[], now: number): ResetReport {
  const { data, meta: { generated_at: dataAsOf } } = codexResets.parse(body);
  if (!freshReport({ dataAsOf }, now)) throw new Error("Stale Codex Resets feed");
  const report: ResetReport = { dataAsOf, notice: null };
  const seen = priorObservations(known, now);
  if (Object.keys(seen).length) report.firstSeenByDeadline = seen;
  const scheduled = scheduledReset.safeParse(data.scheduled_reset);
  if (!scheduled.success) return report;
  const { id, announced_at, scheduled_for: expectedAt, source: { url: sourceUrl } } = scheduled.data;
  const deadline = Date.parse(expectedAt);
  if (!upcoming(deadline, now) || known.some(r => r?.withdrawnDeadlines?.includes(deadline))) return report;
  const firstSeenAt = Math.min(seen[deadline] ?? Date.parse(dataAsOf), Date.parse(announced_at) + PROPAGATION_MS);
  const notice = noticeFor(deadline, ...known) ?? { eventId: `codex-resets:${id}`, revision: 1, expectedAt, sourceUrl };
  return { ...report, notice: { ...notice, firstSeenAt } };
}

export function activeNotice(report: ResetReport | null, now: number) {
  return report?.notice && freshReport(report, now) && Date.parse(report.notice.expectedAt) > now ? report.notice : null;
}

export function withCodexReset(account: UsageAccount, notice: ResetReport["notice"]): UsageAccount {
  if (!notice || account.id !== "codex" || account.status !== "ok" || account.stale) return account;
  const windows = account.windows.map(window => {
    const end = Date.parse(window.resetsAt ?? "");
    if (window.model != null || !isWeeklyWindow(window) || !(end > Date.parse(notice.expectedAt) && end - WEEK <= notice.firstSeenAt)) return window;
    return { ...window, announcedResetAt: notice.expectedAt };
  });
  return { ...account, windows };
}
