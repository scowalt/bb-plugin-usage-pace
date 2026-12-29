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
const backupFeed = z.object({
  meta: z.object({ generated_at: instant }),
  data: z.object({ scheduled_reset: z.unknown() }),
});
const backupReset = z.object({
  id: z.string().regex(/^\d{1,100}$/u), status: z.literal("scheduled"), reset_type: z.literal("regular"),
  scheduled_for: instant, announced_at: instant, text: z.string(),
  source: z.object({ type: z.literal("x_post"), author: z.literal("thsottiaux"), url: source }),
});

function upcoming(deadline: number, now: number): boolean {
  return deadline > now && deadline <= now + WEEK;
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
    const announcement = posts.map(post => evidence.safeParse(post).data)
      .find(post => post?.sourceUrl === sourceUrl && Date.parse(post.publishedAt) <= checked);
    if (!announcement) continue;
    const prior = previous?.notice;
    if (prior?.eventId === eventId && prior.revision > revision) throw new Error("Older NextReset revision");
    if (!notice || deadline < Date.parse(notice.expectedAt)) {
      const sighted = prior?.eventId === eventId ? prior.firstSeenAt
        : prior && Date.parse(prior.expectedAt) === deadline ? checked : seen[deadline] ?? checked;
      const firstSeenAt = Math.min(sighted, Date.parse(announcement.publishedAt));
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

export function readBackupFeed(body: unknown, previous: ResetReport | null, primary: ResetReport | null, now: number): ResetReport {
  const { meta: { generated_at: dataAsOf }, data: { scheduled_reset } } = backupFeed.parse(body);
  const checked = Date.parse(dataAsOf);
  if (!freshReport({ dataAsOf }, now) || (previous && checked < Date.parse(previous.dataAsOf))) {
    throw new Error("Stale Codex Resets feed");
  }
  const report: ResetReport = { dataAsOf, notice: null };
  const seen = priorObservations([previous, primary], now);
  if (Object.keys(seen).length) report.firstSeenByDeadline = seen;
  const parsed = backupReset.safeParse(scheduled_reset);
  if (!parsed.success) return report;
  const { id, scheduled_for: expectedAt, announced_at, text, source: { url: sourceUrl } } = parsed.data;
  const deadline = Date.parse(expectedAt);
  const announced = Date.parse(announced_at);
  const firmTime = statesExactTime(text) && !/\?|\b(?:not|never|no)\b|n['’]t\b/iu.test(text);
  if (!upcoming(deadline, now) || primary?.withdrawnDeadlines?.includes(deadline) || announced > checked || announced >= deadline
    || !sourceUrl.endsWith(`/${id}`) || DOUBT.test(text) || (!firmTime && !statesFirmDay(text))) return report;
  const firstSeenAt = Math.min(seen[deadline] ?? announced, announced);
  report.notice = { eventId: `codex-resets:${id}`, revision: 1, expectedAt, sourceUrl, firstSeenAt };
  return report;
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
