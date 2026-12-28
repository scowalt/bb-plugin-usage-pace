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
export const reportSchema = z.object({ dataAsOf: instant, notice: noticeSchema.nullable() });
export type ResetReport = z.infer<typeof reportSchema>;
const event = noticeSchema.omit({ firstSeenAt: true }).extend({
  lifecycle: z.literal("scheduled"),
  verificationStatus: z.literal("primary_verified"),
  resetType: z.literal("automatic_global"),
  affectedPlans: z.array(z.string()).length(0),
  targetWindowText: z.string().min(1),
  evidence: z.array(z.unknown()),
});
const evidence = z.object({
  tier: z.literal("primary"), verificationStatus: z.literal("primary_verified"),
  role: z.enum(["announcement", "timing_update"]), sourceUrl: source, publishedAt: instant,
});
const feed = z.object({ schemaVersion: z.literal("1.0"), dataAsOf: instant, events: z.array(z.unknown()) });
const revision = z.object({ eventId: z.string(), revision: z.number().int() });
const backupFeed = z.object({ data: z.object({ checked_at: instant, scheduled_reset: z.unknown() }) });
const backupReset = z.object({
  status: z.literal("pending"), reset_type: z.literal("full"), scheduled_for: instant,
  tweet_id: z.string().min(1).max(100), tweet_url: source, text: z.string(),
});
const confirmationFeed = z.object({ data: z.object({ scheduled_reset: z.unknown() }) });
const confirmation = z.object({
  status: z.literal("scheduled"), reset_type: z.literal("regular"), scheduled_for: instant,
  source: z.object({ url: source }),
});

function upcoming(deadline: number, now: number): boolean {
  return deadline > now && deadline <= now + WEEK;
}

function noticeFor(deadline: number, ...reports: (ResetReport | null)[]): ResetReport["notice"] {
  return reports.find(report => report?.notice && Date.parse(report.notice.expectedAt) === deadline)?.notice ?? null;
}

function statesExactTime(text: string): boolean {
  return /\b(?:midnight|noon|\d{1,2}(?::\d\d)?\s*(?:am|pm)|\d{1,2}:\d\d)\b/iu.test(text)
    && !/\b(?:around|maybe|possibly|approximately|tentative)\b/iu.test(text);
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
  const latest = new Map<string, number>();
  for (const row of events) {
    const parsed = revision.safeParse(row);
    if (parsed.success) latest.set(parsed.data.eventId, Math.max(latest.get(parsed.data.eventId) ?? 0, parsed.data.revision));
  }
  let notice: ResetReport["notice"] = null;
  for (const row of events) {
    const parsed = event.safeParse(row);
    if (!parsed.success) continue;
    const { eventId, revision, expectedAt, sourceUrl, targetWindowText, evidence: posts } = parsed.data;
    const deadline = Date.parse(expectedAt);
    if (revision !== latest.get(eventId) || !upcoming(deadline, now) || !statesExactTime(targetWindowText)) continue;
    if (!posts.some(post => {
      const proof = evidence.safeParse(post);
      return proof.success && proof.data.sourceUrl === sourceUrl && Date.parse(proof.data.publishedAt) <= checked;
    })) continue;
    const prior = previous?.notice;
    if (prior?.eventId === eventId && prior.revision > revision) throw new Error("Older NextReset revision");
    if (!notice || deadline < Date.parse(notice.expectedAt)) {
      const firstSeenAt = (prior?.eventId === eventId ? prior : noticeFor(deadline, backup))?.firstSeenAt ?? checked;
      notice = { eventId, revision, expectedAt, sourceUrl, firstSeenAt };
    }
  }
  return { dataAsOf, notice };
}

export async function readBackupFeed(body: unknown, readConfirmation: () => Promise<unknown>, known: readonly (ResetReport | null)[], now: number): Promise<ResetReport> {
  const { checked_at: dataAsOf, scheduled_reset } = backupFeed.parse(body).data;
  if (!freshReport({ dataAsOf }, now)) throw new Error("Stale GPT Resets feed");
  const report: ResetReport = { dataAsOf, notice: null };
  const scheduled = backupReset.safeParse(scheduled_reset);
  if (!scheduled.success) return report;
  const { scheduled_for: expectedAt, tweet_id, tweet_url: sourceUrl, text } = scheduled.data;
  const deadline = Date.parse(expectedAt);
  if (!upcoming(deadline, now) || !statesExactTime(text)) return report;
  const confirmed = confirmation.safeParse(confirmationFeed.parse(await readConfirmation()).data.scheduled_reset);
  if (!confirmed.success || Date.parse(confirmed.data.scheduled_for) !== deadline) return report;
  const notice = noticeFor(deadline, ...known)
    ?? { eventId: `gpt-resets:${tweet_id}`, revision: 1, expectedAt, sourceUrl, firstSeenAt: Date.parse(dataAsOf) };
  return { ...report, notice };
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
