import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { activeNotice, freshReport, readBackupFeed, readResetFeed, reportSchema, type ResetReport } from "./codex-announcements";

const KEY = "codex-reset-report-v1";
const POLL_MS = 10 * 60_000;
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
  let report: ResetReport | null = null;
  let lastCheck: string | null = null;
  let failure: string | null = null;

  function status(now: number) {
    const notice = activeNotice(report, now);
    const state = !controller ? "disabled" : !report ? failure ? "unavailable" : "loading"
      : !freshReport(report, now) ? "stale" : notice ? "scheduled" : "watching";
    return { state, lastCheck, source: report?.source ?? null, dataAsOf: report?.dataAsOf ?? null, failure, notice };
  }

  async function publish(next: ResetReport) {
    const changed = JSON.stringify(report?.notice) !== JSON.stringify(next.notice) || !report || !freshReport(report, Date.now());
    if (next.dataAsOf === report?.dataAsOf && next.source === report.source && !changed) return;
    report = next;
    if (changed) bb.realtime.publish("usage-changed", { fetchedAt: new Date().toISOString() });
    await bb.storage.kv.set(KEY, next);
  }

  async function pollNextReset(signal: AbortSignal) {
    try {
      const body = await readJson(NEXT_RESET, signal);
      if (signal.aborted) return;
      const next = readResetFeed(body, report, Date.now());
      failure = null;
      await publish(next);
    } catch {
      if (!signal.aborted) failure = "Could not verify a fresh NextReset feed.";
    }
  }

  async function pollBackup(signal: AbortSignal) {
    try {
      const body = await readJson(GPT_RESETS, signal);
      const next = await readBackupFeed(body, () => readJson(CODEX_RESETS, signal), report, Date.now());
      if (signal.aborted) return;
      failure = "NextReset is unavailable. Using GPT Resets, checked against Codex Resets.";
      await publish(next);
    } catch {
      if (!signal.aborted) failure = "Could not verify a fresh NextReset or GPT Resets feed.";
    }
  }

  async function poll(signal: AbortSignal) {
    await pollNextReset(signal);
    const lastsUntilNextPoll = report?.source === "NextReset" && freshReport(report, Date.now() + POLL_MS);
    if (!signal.aborted && !lastsUntilNextPoll) await pollBackup(signal);
    if (signal.aborted) return;
    if (failure) bb.log.warn(failure);
    lastCheck = new Date().toISOString();
  }

  function stop() {
    controller?.abort();
    controller = undefined;
    clearInterval(timer);
    report = null;
    lastCheck = null;
    failure = null;
  }
  bb.onDispose(stop);
  async function enable(enabled: boolean) {
    if (!enabled) return stop();
    if (controller) return;
    controller = new AbortController();
    const { signal } = controller;
    const saved = reportSchema.safeParse(await bb.storage.kv.get<unknown>(KEY).catch(() => null));
    if (signal.aborted) return;
    if (saved.success) report = saved.data;
    timer = setInterval(() => void poll(signal), POLL_MS);
    void poll(signal);
  }
  return { enable, status };
}
