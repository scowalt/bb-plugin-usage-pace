import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { activeNotice, freshReport, readBackupFeed, readResetFeed, reportSchema, type ResetReport } from "./codex-announcements";

const NEXT_RESET_KEY = "codex-reset-report-v1";
const BACKUP_KEY = "codex-reset-backup-v1";
const POLL_MS = 10 * 60_000;
const HANDOVER_MS = POLL_MS + 60_000;
const NEXT_RESET = "https://nextreset.org/api/v1/events.json";
const GPT_RESETS = "https://gpt-resets.com/api/v1/status";
const CODEX_RESETS = "https://codex-resets.com/api/v1/status";

async function readJson(url: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(url, {
    headers: { "User-Agent": "UsagePace/1.0 (+https://github.com/scowalt/bb-plugin-usage-pace)", Accept: "application/json" },
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]), redirect: "error",
  });
  if (!response.ok) throw new Error(`${url} HTTP ${response.status}`);
  return response.json();
}

export function createCodexMonitor(bb: Pick<BbPluginApi, "storage" | "log" | "realtime" | "onDispose">) {
  let controller: AbortController | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let nextReset: ResetReport | null = null;
  let backup: ResetReport | null = null;
  let lastCheck: string | null = null;
  let failure: string | null = null;
  let published = "";

  function status(now: number) {
    const useBackup = !activeNotice(nextReset, now) && backup && freshReport(backup, now)
      && (activeNotice(backup, now) || !nextReset || !freshReport(nextReset, now));
    const report = useBackup ? backup : nextReset;
    const notice = activeNotice(report, now);
    const state = !controller ? "disabled" : report && freshReport(report, now) ? notice ? "scheduled" : "watching"
      : !lastCheck ? "loading" : report ? "stale" : "unavailable";
    const source = !report ? null : useBackup ? "GPT Resets" : "NextReset";
    return { state, lastCheck, source, dataAsOf: report?.dataAsOf ?? null, failure, notice };
  }

  function visible() {
    const { state, notice } = status(Date.now());
    return JSON.stringify({ state, notice });
  }

  function publishChange() {
    const current = visible();
    if (current === published) return;
    published = current;
    bb.realtime.publish("usage-changed", { fetchedAt: new Date().toISOString() });
  }

  async function pollNextReset(signal: AbortSignal) {
    try {
      const body = await readJson(NEXT_RESET, signal);
      if (signal.aborted) return;
      const next = readResetFeed(body, nextReset, Date.now(), backup);
      failure = null;
      publishChange();
      nextReset = next;
      if (backup?.notice) {
        const deadline = Date.parse(backup.notice.expectedAt);
        if (next.withdrawnDeadlines?.includes(deadline) || (next.notice && Date.parse(next.notice.expectedAt) !== deadline)) {
          backup = { ...backup, notice: null };
          await bb.storage.kv.set(BACKUP_KEY, backup);
        }
      }
      await bb.storage.kv.set(NEXT_RESET_KEY, next);
    } catch {
      if (!signal.aborted) failure = "Could not verify a fresh NextReset feed.";
    }
  }

  async function pollBackup(signal: AbortSignal) {
    try {
      const body = await readJson(GPT_RESETS, signal);
      const next = await readBackupFeed(body, () => readJson(CODEX_RESETS, signal), [backup, nextReset], Date.now());
      if (signal.aborted) return;
      publishChange();
      backup = next;
      await bb.storage.kv.set(BACKUP_KEY, next);
    } catch {
      if (!signal.aborted && failure) failure = "Could not verify a fresh NextReset or GPT Resets feed.";
    }
  }

  async function poll(signal: AbortSignal) {
    await pollNextReset(signal);
    const now = Date.now();
    const needsBackup = !nextReset || !activeNotice(nextReset, now) || !freshReport(nextReset, now + HANDOVER_MS);
    if (!signal.aborted && needsBackup) await pollBackup(signal);
    if (signal.aborted) return;
    if (failure) bb.log.warn(failure);
    lastCheck = new Date().toISOString();
    publishChange();
  }

  async function load(key: string) {
    const saved = reportSchema.safeParse(await bb.storage.kv.get<unknown>(key).catch(() => null));
    return saved.success ? saved.data : null;
  }

  function stop() {
    controller?.abort();
    controller = undefined;
    clearInterval(timer);
    nextReset = null;
    backup = null;
    lastCheck = null;
    failure = null;
  }
  bb.onDispose(stop);
  async function enable(enabled: boolean) {
    if (!enabled) return stop();
    if (controller) return;
    controller = new AbortController();
    const { signal } = controller;
    const saved = await Promise.all([load(NEXT_RESET_KEY), load(BACKUP_KEY)]);
    if (signal.aborted) return;
    [nextReset, backup] = saved;
    published = visible();
    timer = setInterval(() => void poll(signal), POLL_MS);
    void poll(signal);
  }
  return { enable, status };
}
