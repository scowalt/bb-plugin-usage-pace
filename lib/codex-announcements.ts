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
  targetWindowText: z.string().min(1),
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
const backupFeed = z.object({ data: z.object({ checked_at: instant, scheduled_reset: z.unknown(), active_watch: z.unknown().optional() }) });
const backupReset = z.object({
  status: z.literal("pending"), reset_type: z.literal("full"), scheduled_for: instant,
  tweet_id: z.string().min(1).max(100), tweet_url: source, text: z.string(),
});
const backupWatch = z.object({
  reset_type: z.literal("full"), expires_at: instant,
  tweet_id: z.string().min(1).max(100), tweet_url: source, text: z.string(),
});
const confirmationFeed = z.object({ data: z.object({ scheduled_reset: z.unknown() }) });
const confirmation = z.object({
  status: z.literal("scheduled"), reset_type: z.literal("regular"), scheduled_for: instant, announced_at: instant.optional(),
  source: z.object({ url: source }),
});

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

function statesExactTime(text: string): boolean {
  return /\b(?:midnight|noon|\d{1,2}(?::\d\d)?\s*(?:am|pm)|\d{1,2}:\d\d)\b/iu.test(text)
    && !/\b(?:around|maybe|possibly|approximately|tentative)\b/iu.test(text);
}

const PLAIN_WORDS = new Set(("a again all and another are at be by codex coming day do doing end eod everyone for full global going happening "
  + "i in is it land landing lands limits ll more new of on one our plans rate re reset resets resetting ship shipping ships the there "
  + "this today tomorrow tonight usage we will your").split(" "));
const DOUBT = /🤞|\b(?:maybe|possibly|probably|perhaps|likely|hope|hoping|hopefully|tentative|might|if|unless|assuming|think|guess|not sure|promises?|quote me|kidding|jk|jok\w+|fingers crossed|cancel\w*|postpone\w*|delay\w*)\b/iu;

function statesFirmDay(text: string): boolean {
  const post = text.replace(/@\w+|https?:\/\/\S+/gu, " ");
  return !DOUBT.test(post) && (post.match(/[^.!?\n]+[.!?]*/gu) ?? []).some(sentence =>
    /\b(?:today|tonight|tomorrow)\b/iu.test(sentence) && /\breset/iu.test(sentence) && !sentence.includes("?")
    && (sentence.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).every(word => PLAIN_WORDS.has(word)));
}

function announcedPost(scheduled_reset: unknown, active_watch: unknown, now: number) {
  const scheduled = backupReset.safeParse(scheduled_reset);
  if (scheduled.success) {
    const { tweet_id, tweet_url, text, scheduled_for } = scheduled.data;
    if (statesExactTime(text)) return { tweet_id, tweet_url, deadline: Date.parse(scheduled_for) };
    return statesFirmDay(text) ? { tweet_id, tweet_url, deadline: null } : null;
  }
  const watch = backupWatch.safeParse(active_watch);
  if (scheduled_reset != null || !watch.success) return null;
  const { tweet_id, tweet_url, text, expires_at } = watch.data;
  return Date.parse(expires_at) > now && statesFirmDay(text) ? { tweet_id, tweet_url, deadline: null } : null;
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
    const { eventId, revision, expectedAt, sourceUrl, targetWindowText, evidence: posts } = parsed.data;
    if (revision !== current.revision || !statesExactTime(targetWindowText)) continue;
    if (!posts.some(post => {
      const proof = evidence.safeParse(post);
      return proof.success && proof.data.sourceUrl === sourceUrl && Date.parse(proof.data.publishedAt) <= checked;
    })) continue;
    const prior = previous?.notice;
    if (prior?.eventId === eventId && prior.revision > revision) throw new Error("Older NextReset revision");
    if (!notice || deadline < Date.parse(notice.expectedAt)) {
      const firstSeenAt = prior?.eventId === eventId ? prior.firstSeenAt
        : prior && Date.parse(prior.expectedAt) === deadline ? checked : seen[deadline] ?? checked;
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

export async function readBackupFeed(body: unknown, readConfirmation: () => Promise<unknown>, known: readonly (ResetReport | null)[], now: number): Promise<ResetReport> {
  const { checked_at: dataAsOf, scheduled_reset, active_watch } = backupFeed.parse(body).data;
  if (!freshReport({ dataAsOf }, now)) throw new Error("Stale GPT Resets feed");
  const report: ResetReport = { dataAsOf, notice: null };
  const seen = priorObservations(known, now);
  if (Object.keys(seen).length) report.firstSeenByDeadline = seen;
  const usable = (deadline: number) => upcoming(deadline, now) && !known.some(r => r?.withdrawnDeadlines?.includes(deadline));
  const post = announcedPost(scheduled_reset, active_watch, now);
  if (!post || (post.deadline !== null && !usable(post.deadline))) return report;
  const confirmed = confirmation.safeParse(confirmationFeed.parse(await readConfirmation()).data.scheduled_reset);
  if (!confirmed.success) return report;
  const { scheduled_for: expectedAt, announced_at, source: { url } } = confirmed.data;
  const deadline = Date.parse(expectedAt);
  let firstSeenAt = seen[deadline] ?? Date.parse(dataAsOf);
  if (post.deadline === null) {
    if (url !== post.tweet_url || !announced_at || !usable(deadline)) return report;
    firstSeenAt = Math.min(firstSeenAt, Date.parse(announced_at));
  } else if (deadline !== post.deadline) return report;
  const notice = noticeFor(deadline, ...known)
    ?? { eventId: `gpt-resets:${post.tweet_id}`, revision: 1, expectedAt, sourceUrl: post.tweet_url, firstSeenAt };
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
