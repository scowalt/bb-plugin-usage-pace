import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { activeNotice, freshReport, readResetFeed, reportSchema, type ResetReport } from "./codex-announcements";

const KEY = "codex-reset-report-v1";
const URL = "https://nextreset.org/api/v1/events.json";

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
    return { state, lastCheck, dataAsOf: report?.dataAsOf ?? null, failure, notice };
  }

  async function poll(signal: AbortSignal) {
    try {
      const response = await fetch(URL, {
        headers: { "User-Agent": "UsagePace/1.0 (+https://github.com/scowalt/bb-plugin-usage-pace)", Accept: "application/json" },
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]), redirect: "error",
      });
      if (!response.ok) throw new Error(`NextReset HTTP ${response.status}`);
      const body: unknown = await response.json();
      if (signal.aborted) return;
      const next = readResetFeed(body, report, Date.now());
      const changed = JSON.stringify(report?.notice) !== JSON.stringify(next.notice) || !report || !freshReport(report, Date.now());
      failure = null;
      if (next.dataAsOf !== report?.dataAsOf || changed) {
        report = next;
        if (changed) bb.realtime.publish("usage-changed", { fetchedAt: new Date().toISOString() });
        await bb.storage.kv.set(KEY, next);
      }
    } catch {
      if (signal.aborted) return;
      failure = "Could not verify a fresh NextReset feed.";
      bb.log.warn(failure);
    } finally {
      if (!signal.aborted) lastCheck = new Date().toISOString();
    }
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
    timer = setInterval(() => void poll(signal), 10 * 60_000);
    void poll(signal);
  }
  return { enable, status };
}
