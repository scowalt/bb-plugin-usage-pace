import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { at, HOUR, makeAccount, NOW } from "../tests/usage-fixtures";
import { activeNotice, readBackupFeed, readResetFeed, withCodexReset } from "./codex-announcements";
import { createCodexMonitor } from "./codex-monitor";
import { accountWithPace } from "./usage-cli";
import { compactUsageRows } from "./compact-usage";

const sourceUrl = "https://x.com/thsottiaux/status/2136595292728484104";
const announcement = {
  eventId: "a", revision: 2, resetType: "automatic_global", lifecycle: "scheduled", verificationStatus: "primary_verified",
  sourceUrl, expectedAt: at(24), targetWindowText: "tomorrow by 4pm PST", affectedPlans: [],
  evidence: [{ role: "announcement", tier: "primary", verificationStatus: "primary_verified", publishedAt: at(-1), sourceUrl }],
};
const feed = { schemaVersion: "1.0", dataAsOf: at(0), events: [announcement] };
const report = readResetFeed(feed, null, NOW);
const codex = makeAccount({ id: "codex", displayName: "Codex" });

describe("announced global Codex resets", () => {
  it.each([{ lifecycle: "confirmed" }, { resetType: "banked" }, { verificationStatus: "inferred" }, { affectedPlans: ["business"] },
    { expectedAt: at(-1) }, { targetWindowText: "tomorrow around 4pm" }, { targetWindowText: "tomorrow by EOD" },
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

const gptReset = {
  status: "pending", reset_type: "full", scheduled_for: at(24), observed_at: at(-1), tweet_id: "2136995950824673692",
  tweet_url: "https://x.com/thsottiaux/status/2136995950824673692", author: "thsottiaux", text: "Tomorrow there is another one. Lands by 4pm PST.",
};
const codexReset = {
  id: "2136995950824673692", status: "scheduled", reset_type: "regular", announced_at: at(-1), scheduled_for: at(24), text: gptReset.text,
  source: { type: "x_post", author: "thsottiaux", url: gptReset.tweet_url },
};
const gptFeed = (scheduled_reset: unknown, checked_at = at(0)) => ({ data: { checked_at, scheduled_reset } });
const codexFeed = (scheduled_reset: unknown) => ({ data: { scheduled_reset } });

describe("backup reset feeds", () => {
  it("accepts a deadline both backups list and keeps when it was first seen", async () => {
    const fresh = await readBackupFeed(gptFeed(gptReset), async () => codexFeed(codexReset), null, NOW);
    expect(fresh).toMatchObject({ source: "GPT Resets", notice: { expectedAt: at(24), sourceUrl: gptReset.tweet_url, firstSeenAt: NOW } });
    const later = await readBackupFeed(gptFeed(gptReset, at(1)), async () => codexFeed(codexReset), report, NOW + HOUR);
    expect(later.notice).toEqual(report.notice);
    const recovered = readResetFeed(feed, { ...fresh, dataAsOf: at(1) }, NOW + HOUR);
    expect(recovered).toMatchObject({ source: "NextReset", notice: { eventId: "a", firstSeenAt: NOW } });
  });

  it.each([null, { ...codexReset, scheduled_for: at(23) }, { ...codexReset, scheduled_for: null }, { ...codexReset, reset_type: "banked" }])("ignores a deadline Codex Resets lists as %j", async other => {
    expect((await readBackupFeed(gptFeed(gptReset), async () => codexFeed(other), report, NOW)).notice).toBeNull();
  });

  it.each([null, { ...gptReset, reset_type: "banked" }, { ...gptReset, status: "awaiting_confirmation" }, { ...gptReset, scheduled_for: at(-1) },
    { ...gptReset, scheduled_for: at(169) }, { ...gptReset, text: "Maybe by 4pm" }, { ...gptReset, text: "Tomorrow by EOD" },
    { ...gptReset, tweet_url: "https://x.com/someone/status/1" }])("ignores GPT Resets entry %j without asking Codex Resets", async entry => {
    const confirm = vi.fn();
    expect((await readBackupFeed(gptFeed(entry), confirm, report, NOW)).notice).toBeNull();
    expect(confirm).not.toHaveBeenCalled();
  });

  it("rejects a stale backup and a deadline it cannot check", async () => {
    await expect(readBackupFeed(gptFeed(null, at(-2)), async () => codexFeed(null), null, NOW)).rejects.toThrow();
    await expect(readBackupFeed(gptFeed(null, "unknown"), async () => codexFeed(null), null, NOW)).rejects.toThrow();
    await expect(readBackupFeed(gptFeed(gptReset), async () => { throw new Error("offline"); }, null, NOW)).rejects.toThrow();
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
  expect(request).toHaveBeenCalledTimes(3);
});

it("never goes stale while a backup is live, returns to NextReset, and goes stale without either", async () => {
  vi.useFakeTimers(); vi.setSystemTime(NOW);
  const firstSeenAt = NOW - 5 * 60_000;
  let nextReset: unknown = { ...feed, dataAsOf: new Date(firstSeenAt).toISOString() };
  let backupUp = true;
  const asked: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
    const { hostname } = new URL(String(input));
    asked.push(hostname);
    if (hostname === "nextreset.org") return Response.json(nextReset);
    if (!backupUp) return new Response(null, { status: 503 });
    return Response.json(hostname === "gpt-resets.com" ? gptFeed(gptReset, new Date().toISOString()) : codexFeed(codexReset));
  });
  const { bb, harness } = createFakePluginHost({ pluginId: "usage-pace" });
  const monitor = createCodexMonitor(bb);
  await monitor.enable(true);
  const states = new Set<string>();
  const run = async (minutes: number) => {
    states.clear();
    for (let minute = 0; minute < minutes; minute++) {
      await vi.advanceTimersByTimeAsync(60_000);
      states.add(monitor.status(Date.now()).state);
    }
  };
  await run(100);
  expect(new Set(asked)).toEqual(new Set(["nextreset.org"]));
  await run(140);
  expect([...states]).toEqual(["scheduled"]);
  expect(monitor.status(Date.now())).toMatchObject({ source: "GPT Resets", notice: { expectedAt: at(24) } });
  nextReset = { ...feed, dataAsOf: new Date(Date.now() - 5 * 60_000).toISOString() };
  await run(10);
  expect(monitor.status(Date.now())).toMatchObject({ source: "NextReset", failure: null, notice: { eventId: "a", firstSeenAt } });
  backupUp = false;
  await run(130);
  expect(monitor.status(Date.now()).state).toBe("stale");
  await harness.lifecycle.dispose();
});
