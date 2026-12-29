import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { at, HOUR, makeAccount, NOW } from "../tests/usage-fixtures";
import { activeNotice, readCodexResets, readResetFeed, withCodexReset } from "./codex-announcements";
import { createCodexMonitor } from "./codex-monitor";
import { accountWithPace } from "./usage-cli";
import { compactUsageRows } from "./compact-usage";

const sourceUrl = "https://x.com/thsottiaux/status/2136595292728484104";
const announcement = {
  eventId: "a", revision: 2, resetType: "automatic_global", lifecycle: "scheduled", verificationStatus: "primary_verified",
  sourceUrl, expectedAt: at(24), targetWindowText: "tomorrow by 4pm PST", affectedPlans: [],
  evidence: [{ role: "announcement", tier: "primary", verificationStatus: "primary_verified", publishedAt: at(-0.25), sourceUrl }],
};
const feed = { schemaVersion: "1.0", dataAsOf: at(0), events: [announcement] };
const report = readResetFeed(feed, null, NOW);
const codex = makeAccount({ id: "codex", displayName: "Codex" });

describe("announced global Codex resets", () => {
  it.each([{ lifecycle: "confirmed" }, { resetType: "banked" }, { verificationStatus: "inferred" }, { affectedPlans: ["business"] },
    { expectedAt: at(-1) },
    { evidence: [] }, { sourceUrl: "https://example.com/post" }, { expectedAt: null }])("ignores %j", change => {
    expect(readResetFeed({ ...feed, events: [{ ...announcement, ...change }] }, report, NOW).notice).toBeNull();
  });

  it("revises a deadline without applying it to a new week and drops a withdrawn event", () => {
    const update = { ...announcement, revision: 3, expectedAt: at(20) };
    const next = readResetFeed({ ...feed, events: [update, announcement], dataAsOf: at(1) }, report, NOW + HOUR);
    expect(next.notice).toMatchObject({ expectedAt: at(20), firstSeenAt: NOW });
    const rollover = makeAccount({ id: "codex", windows: [{ ...codex.windows[1]!, resetsAt: at(168.5) }] });
    expect(withCodexReset(rollover, next.notice).windows[0]?.announcedResetAt).toBeUndefined();
    expect(readResetFeed({ ...feed, events: [announcement, { ...update, lifecycle: "retracted" }] }, report, NOW).notice).toBeNull();
    expect(readResetFeed({ ...feed, events: [] }, report, NOW).notice).toBeNull();
    expect(activeNotice({ ...next, dataAsOf: at(19) }, NOW + 20 * HOUR)).toBeNull();
    expect(activeNotice(next, NOW + 3 * HOUR)).toBeNull();
    expect(() => readResetFeed(feed, next, NOW + HOUR)).toThrow();
  });

  it.each([[null, null], [null, { dataAsOf: at(-1), notice: { eventId: "codex-resets:1", revision: 1, expectedAt: at(23), sourceUrl, firstSeenAt: NOW } }]])("keeps a week from a reset that landed before NextReset was first read on normal pace: %j", (previous, backup) => {
    const late = readResetFeed({ ...feed, dataAsOf: at(5) }, previous, NOW + 5 * HOUR, backup);
    expect(late.notice).toMatchObject({ expectedAt: at(24), firstSeenAt: NOW });
    const landed = makeAccount({ id: "codex", windows: [{ ...codex.windows[1]!, resetsAt: at(172) }] });
    expect(withCodexReset(landed, late.notice).windows[0]?.announcedResetAt).toBeUndefined();
    expect(withCodexReset(codex, late.notice).windows[1]?.announcedResetAt).toBe(at(24));
    expect(readCodexResets(codexFeed({ ...codexReset, announced_at: at(-0.25) }, at(5)), [late], NOW + 5 * HOUR).notice?.firstSeenAt).toBe(NOW);
  });

  it("keeps raw limits, short windows, other providers and earlier natural resets untouched", () => {
    const account = withCodexReset(codex, report.notice);
    const result = accountWithPace(account, at(0), NOW);
    expect(result.windows.map(w => w.pace?.target)).toEqual(["reset", "announced-reset", "reset"]);
    expect(result.windows[1]).toMatchObject({ resetsAt: at(48), pace: { windowMs: 144 * HOUR, budgetPerHour: 2, resetsAtMs: NOW + 24 * HOUR } });
    expect(withCodexReset(makeAccount(), report.notice).windows).toEqual(codex.windows);
    expect(withCodexReset(codex, { ...report.notice!, expectedAt: at(49) }).windows).toEqual(codex.windows);
    const rows = compactUsageRows({ data: { providers: [account], fetchedAt: at(0), error: null }, error: null, loading: false }, NOW);
    expect(rows[0]?.windows[0]?.detail).toContain("reset expected within");
  });
});

const codexReset = {
  id: "2137714741552595054", status: "scheduled", reset_type: "regular", announced_at: at(-1), scheduled_for: at(24), text: "We will reset again tomorrow",
  source: { type: "x_post", author: "thsottiaux", url: "https://x.com/thsottiaux/status/2137714741552595054" },
};
const codexFeed = (scheduled_reset: unknown, generated_at = at(0)) => ({ data: { scheduled_reset }, meta: { generated_at } });

describe("Codex Resets", () => {
  it("uses its scheduled reset and keeps when a deadline was first seen", () => {
    const fresh = readCodexResets(codexFeed(codexReset), [], NOW);
    expect(fresh).toMatchObject({ dataAsOf: at(0), notice: { expectedAt: at(24), sourceUrl: codexReset.source.url, firstSeenAt: NOW - 0.75 * HOUR } });
    expect(withCodexReset(codex, fresh.notice).windows[1]?.announcedResetAt).toBe(at(24));
    expect(readCodexResets(codexFeed(codexReset, at(1)), [null, report], NOW + HOUR).notice).toEqual({ ...report.notice, firstSeenAt: NOW - 0.75 * HOUR });
    const recovered = readResetFeed({ ...feed, dataAsOf: at(1) }, null, NOW + HOUR, fresh);
    expect(recovered.notice).toMatchObject({ eventId: "a", firstSeenAt: NOW - 0.75 * HOUR });
    const replaced = readResetFeed({ ...feed, dataAsOf: at(1), events: [{ ...announcement, eventId: "b", evidence: [{ ...announcement.evidence[0], publishedAt: at(0.9) }] }] }, report, NOW + HOUR);
    expect(replaced.notice).toMatchObject({ eventId: "b", firstSeenAt: NOW + HOUR });
  });

  it.each([null, { ...codexReset, reset_type: "banked" }, { ...codexReset, status: "landed" }, { ...codexReset, scheduled_for: null }, { ...codexReset, scheduled_for: at(-1) },
    { ...codexReset, scheduled_for: at(169) }, { ...codexReset, source: { url: "https://x.com/someone/status/1" } }])("ignores %j", entry => {
    expect(readCodexResets(codexFeed(entry), [report], NOW).notice).toBeNull();
  });

  it("paces a week that starts as the post goes out, but not one from a reset that landed early", () => {
    const { notice } = readCodexResets(codexFeed(codexReset), [], NOW);
    const week = (start: number) => withCodexReset(makeAccount({ id: "codex", windows: [{ ...codex.windows[1]!, resetsAt: at(168 + start) }] }), notice).windows[0]?.announcedResetAt;
    expect(week(-0.9)).toBe(at(24));
    expect(week(-0.5)).toBeUndefined();
  });

  it("keeps the new week on normal pace when a saved notice was first seen after the reset landed", () => {
    const saved = { dataAsOf: at(5), notice: { ...report.notice!, firstSeenAt: NOW + 5 * HOUR } };
    const landed = makeAccount({ id: "codex", windows: [{ ...codex.windows[1]!, resetsAt: at(172) }] });
    expect(withCodexReset(landed, saved.notice).windows[0]?.announcedResetAt).toBe(at(24));
    const { notice } = readCodexResets(codexFeed(codexReset, at(6)), [saved, null], NOW + 6 * HOUR);
    expect(notice).toMatchObject({ eventId: "a", expectedAt: at(24), firstSeenAt: NOW - 0.75 * HOUR });
    expect(withCodexReset(landed, notice).windows[0]?.announcedResetAt).toBeUndefined();
  });

  it("stays off a deadline NextReset withdrew", () => {
    const withdrawn = { dataAsOf: at(0), notice: null, withdrawnDeadlines: [NOW + 24 * HOUR] };
    expect(readCodexResets(codexFeed(codexReset), [withdrawn], NOW).notice).toBeNull();
  });

  it.each([null, { ...codexReset, scheduled_for: at(23) }])("keeps a rolled week on normal pace after a gap: %j", other => {
    const first = readCodexResets(codexFeed(codexReset), [], NOW);
    const gap = readCodexResets(codexFeed(other, at(1)), [first], NOW + HOUR);
    const resumed = readCodexResets(codexFeed(codexReset, at(2)), [gap], NOW + 2 * HOUR);
    const rolled = makeAccount({ id: "codex", windows: [{ ...codex.windows[1]!, resetsAt: at(169.5) }] });
    expect(withCodexReset(rolled, resumed.notice).windows[0]?.announcedResetAt).toBeUndefined();
    expect(resumed.notice?.firstSeenAt).toBe(first.notice?.firstSeenAt);
    expect(readResetFeed({ ...feed, dataAsOf: at(2) }, null, NOW + 2 * HOUR, gap).notice?.firstSeenAt).toBe(first.notice?.firstSeenAt);
  });

  it("rejects a stale or undated response", () => {
    expect(() => readCodexResets(codexFeed(codexReset, at(-2)), [], NOW)).toThrow();
    expect(() => readCodexResets(codexFeed(codexReset, "unknown"), [], NOW)).toThrow();
  });
});

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it("polls only when enabled, tolerates a failed read, and stops on disposal", async () => {
  vi.useFakeTimers(); vi.setSystemTime(NOW);
  const request = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json(feed)).mockRejectedValueOnce(new Error("offline")).mockResolvedValue(Response.json({ ...feed, events: [] }));
  const { bb, harness } = createFakePluginHost({ pluginId: "usage-pace" });
  const monitor = createCodexMonitor(bb);
  await monitor.enable(false);
  expect(request).not.toHaveBeenCalled();
  await monitor.enable(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(monitor.status(Date.now()).notice?.expectedAt).toBe(at(24));
  await vi.advanceTimersByTimeAsync(600_000);
  expect(monitor.status(Date.now()).state).toBe("scheduled");
  expect(monitor.status(Date.now()).failure).not.toBeNull();
  await vi.advanceTimersByTimeAsync(600_000);
  expect(monitor.status(Date.now()).state).toBe("watching");
  await harness.lifecycle.dispose();
  await vi.advanceTimersByTimeAsync(600_000);
  expect(request).toHaveBeenCalledTimes(4);
});

describe("an outage", () => {
  let nextReset: unknown;
  let backupUp: boolean;
  let asked: Set<string>;
  const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  const setup = async (saved?: unknown) => {
    vi.useFakeTimers(); vi.setSystemTime(NOW);
    backupUp = true;
    asked = new Set();
    vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      const { hostname } = new URL(String(input));
      asked.add(hostname);
      await delay(9_000);
      if (hostname === "nextreset.org") return nextReset ? Response.json(nextReset) : new Response(null, { status: 503 });
      if (!backupUp) return new Response(null, { status: 503 });
      return Response.json(codexFeed(codexReset, new Date().toISOString()));
    });
    const { bb, harness } = createFakePluginHost({ pluginId: "usage-pace" });
    if (saved) await bb.storage.kv.set("codex-reset-report-v1", saved);
    const monitor = createCodexMonitor(bb);
    await monitor.enable(true);
    const run = async (minutes: number) => {
      const seen = new Set<string>();
      for (let second = 0; second < minutes * 60; second++) {
        await vi.advanceTimersByTimeAsync(1_000);
        const { state, source } = monitor.status(Date.now());
        seen.add(`${state} ${source}`);
      }
      return [...seen];
    };
    return { harness, monitor, run };
  };

  it("uses Codex Resets while fresh NextReset is silent, then prefers NextReset", async () => {
    nextReset = { ...feed, events: [] };
    const { harness, monitor, run } = await setup();
    await run(1);
    const firstSeenAt = monitor.status(Date.now()).notice?.firstSeenAt;
    expect(monitor.status(Date.now())).toMatchObject({ state: "scheduled", source: "Codex Resets", notice: { expectedAt: at(24) } });
    nextReset = { ...feed, dataAsOf: new Date().toISOString() };
    await run(11);
    expect(monitor.status(Date.now())).toMatchObject({ source: "NextReset", notice: { firstSeenAt } });
    const rolled = makeAccount({ id: "codex", windows: [{ ...codex.windows[1]!, resetsAt: at(168.01) }] });
    expect(withCodexReset(rolled, monitor.status(Date.now()).notice).windows[0]?.announcedResetAt).toBeUndefined();
    await harness.lifecycle.dispose();
  });

  it("never flashes a superseded backup while checking a withdrawal", async () => {
    nextReset = { ...feed, events: [] };
    const { harness, monitor, run } = await setup();
    await run(1);
    expect(monitor.status(Date.now()).notice?.expectedAt).toBe(at(24));
    nextReset = { ...feed, events: [{ ...announcement, expectedAt: at(20) }] };
    await run(10);
    expect(monitor.status(Date.now()).notice?.expectedAt).toBe(at(20));
    nextReset = { ...feed, events: [] };
    backupUp = false;
    expect(await run(11)).toEqual(["scheduled NextReset", "watching NextReset"]);
    await harness.lifecycle.dispose();
  });

  it("honors a retraction that no longer lists the scheduled time", async () => {
    nextReset = { ...feed, events: [announcement, { eventId: "a", revision: 3, lifecycle: "retracted", expectedAt: null }] };
    const { harness, monitor, run } = await setup();
    await run(1);
    expect(monitor.status(Date.now()).notice).toBeNull();
    await harness.lifecycle.dispose();
  });

  it.each(["confirmed", "retracted", "cancelled", "completed", "withdrawn"])("does not restore a %s reset from the backups", async lifecycle => {
    nextReset = { ...feed, events: [announcement, { ...announcement, revision: 3, lifecycle }] };
    const { harness, monitor, run } = await setup();
    await run(1);
    expect(monitor.status(Date.now()).notice).toBeNull();
    nextReset = { ...feed, events: [] };
    await run(11);
    expect(monitor.status(Date.now()).notice).toBeNull();
    await harness.lifecycle.dispose();
  });

  it.each([0, 5, 9.75, 9.9])("hands over without a gap when the last NextReset data is %s minutes older than a poll", async age => {
    const firstSeenAt = NOW - age * 60_000;
    nextReset = { ...feed, dataAsOf: new Date(firstSeenAt).toISOString() };
    const { harness, monitor, run } = await setup();
    await run(1);
    expect(await run(95)).toEqual(["scheduled NextReset"]);
    expect([...asked]).toEqual(["nextreset.org"]);
    expect(await run(140)).toEqual(["scheduled NextReset", "scheduled Codex Resets"]);
    nextReset = { ...feed, dataAsOf: new Date(Date.now() - 5 * 60_000).toISOString() };
    await run(11);
    expect(monitor.status(Date.now())).toMatchObject({ source: "NextReset", failure: null, notice: { eventId: "a", firstSeenAt } });
    nextReset = null;
    backupUp = false;
    await run(130);
    expect(monitor.status(Date.now()).state).toBe("stale");
    await harness.lifecycle.dispose();
  });

  it("signals the UI once when a deadline passes and once when the switch drops a notice", async () => {
    nextReset = { ...feed, events: [{ ...announcement, expectedAt: at(1) }] };
    const { harness, monitor, run } = await setup();
    backupUp = false;
    const signals = () => harness.inspection.realtimeSignals.length;
    await run(5);
    expect(signals()).toBe(1);
    expect(await run(70)).toEqual(["scheduled NextReset", "watching NextReset"]);
    expect(signals()).toBe(2);
    nextReset = { ...feed, dataAsOf: new Date().toISOString(), events: [{ ...announcement, expectedAt: at(9) }] };
    await run(10);
    expect(signals()).toBe(3);
    vi.mocked(fetch).mockImplementation(async input => String(input).includes("codex-resets")
      ? Response.json(codexFeed(null, new Date().toISOString())) : new Response(null, { status: 503 }));
    await run(150);
    expect(monitor.status(Date.now())).toMatchObject({ state: "watching", source: "Codex Resets", notice: null });
    expect(signals()).toBe(4);
    await harness.lifecycle.dispose();
  });

  it.each([false, true])("signals a notice that lapses and returns between polls (backup up: %s)", async up => {
    nextReset = { ...feed, dataAsOf: new Date(NOW - 5 * 60_000).toISOString() };
    const { harness, monitor, run } = await setup();
    vi.mocked(fetch).mockImplementation(async input => String(input).includes("nextreset") ? Response.json(nextReset)
      : up ? Response.json(codexFeed(null, new Date().toISOString())) : new Response(null, { status: 503 }));
    await run(114);
    const before = harness.inspection.realtimeSignals.length;
    await run(5);
    expect(monitor.status(Date.now()).notice).toBeNull();
    nextReset = { ...feed, dataAsOf: new Date().toISOString() };
    await run(2);
    expect(monitor.status(Date.now()).notice).toMatchObject({ eventId: "a" });
    expect(harness.inspection.realtimeSignals.length).toBeGreaterThan(before);
    await run(20);
    expect(harness.inspection.realtimeSignals).toHaveLength(before + 2);
    await harness.lifecycle.dispose();
  });

  it("reports loading, not stale, until the first check after a restart", async () => {
    nextReset = null;
    const { harness, run } = await setup({ dataAsOf: at(-4), notice: null });
    expect(await run(5)).toEqual(["loading NextReset", "scheduled Codex Resets"]);
    await harness.lifecycle.dispose();
  });
});
