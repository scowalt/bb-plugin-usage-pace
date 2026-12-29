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
    const fresh = await readBackupFeed(gptFeed(gptReset), async () => codexFeed(codexReset), [], NOW);
    expect(fresh).toMatchObject({ dataAsOf: at(0), notice: { expectedAt: at(24), sourceUrl: gptReset.tweet_url, firstSeenAt: NOW } });
    const later = await readBackupFeed(gptFeed(gptReset, at(1)), async () => codexFeed(codexReset), [null, report], NOW + HOUR);
    expect(later.notice).toEqual(report.notice);
    const recovered = readResetFeed({ ...feed, dataAsOf: at(1) }, null, NOW + HOUR, fresh);
    expect(recovered.notice).toMatchObject({ eventId: "a", firstSeenAt: NOW });
    const replaced = readResetFeed({ ...feed, dataAsOf: at(1), events: [{ ...announcement, eventId: "b" }] }, report, NOW + HOUR);
    expect(replaced.notice).toMatchObject({ eventId: "b", firstSeenAt: NOW + HOUR });
  });

  it.each([null, { ...codexReset, scheduled_for: at(23) }, { ...codexReset, scheduled_for: null }, { ...codexReset, reset_type: "banked" }])("ignores a deadline Codex Resets lists as %j", async other => {
    expect((await readBackupFeed(gptFeed(gptReset), async () => codexFeed(other), [report], NOW)).notice).toBeNull();
  });

  it.each([null, { ...gptReset, reset_type: "banked" }, { ...gptReset, status: "awaiting_confirmation" }, { ...gptReset, scheduled_for: at(-1) },
    { ...gptReset, scheduled_for: at(169) }, { ...gptReset, text: "Maybe by 4pm" }, { ...gptReset, text: "Tomorrow by EOD" },
    { ...gptReset, tweet_url: "https://x.com/someone/status/1" }])("ignores GPT Resets entry %j without asking Codex Resets", async entry => {
    const confirm = vi.fn();
    expect((await readBackupFeed(gptFeed(entry), confirm, [report], NOW)).notice).toBeNull();
    expect(confirm).not.toHaveBeenCalled();
  });

  it.each([null, { ...codexReset, scheduled_for: at(23) }])("keeps a rolled week on normal pace after a backup gap: %j", async other => {
    const first = await readBackupFeed(gptFeed(gptReset), async () => codexFeed(codexReset), [], NOW);
    const gap = await readBackupFeed(gptFeed(other ? gptReset : null, at(1)), async () => codexFeed(other), [first], NOW + HOUR);
    expect(gap.notice).toBeNull();
    const resumed = await readBackupFeed(gptFeed(gptReset, at(2)), async () => codexFeed(codexReset), [gap], NOW + 2 * HOUR);
    const rolled = makeAccount({ id: "codex", windows: [{ ...codex.windows[1]!, resetsAt: at(169.5) }] });
    expect(withCodexReset(rolled, resumed.notice).windows[0]?.announcedResetAt).toBeUndefined();
    expect(resumed.notice?.firstSeenAt).toBe(NOW);
    expect(readResetFeed({ ...feed, dataAsOf: at(2) }, null, NOW + 2 * HOUR, gap).notice?.firstSeenAt).toBe(NOW);
  });

  describe("a post that names a day but no time", () => {
    const watch = {
      level: "elevated", reset_type: "full", expires_at: at(38), tweet_id: "2137714741552595054",
      tweet_url: "https://x.com/thsottiaux/status/2137714741552595054", author: "thsottiaux", text: "@mgeorgi We will reset again tomorrow",
    };
    const listed = { ...codexReset, id: watch.tweet_id, scheduled_for: at(17), text: watch.text, source: { ...codexReset.source, url: watch.tweet_url } };
    const watching = (active_watch: unknown, scheduled_reset: unknown = null) => ({ data: { checked_at: at(0), scheduled_reset, active_watch } });
    const scheduled = { ...gptReset, tweet_id: watch.tweet_id, tweet_url: watch.tweet_url, text: watch.text, scheduled_for: at(9) };

    it.each([["watched", watching(watch)], ["scheduled", watching(null, scheduled)]])("uses the Codex Resets deadline while GPT Resets lists it as %s", async (_, body) => {
      const { notice } = await readBackupFeed(body, async () => codexFeed(listed), [], NOW);
      expect(notice).toMatchObject({ expectedAt: at(17), sourceUrl: watch.tweet_url, firstSeenAt: NOW - HOUR });
      expect(withCodexReset(codex, notice).windows[1]?.announcedResetAt).toBe(at(17));
      const landed = makeAccount({ id: "codex", windows: [{ ...codex.windows[1]!, resetsAt: at(167.5) }] });
      expect(withCodexReset(landed, notice).windows[0]?.announcedResetAt).toBeUndefined();
    });

    it.each(["Tomorrow, we reset again. Will just say that it will by by EOD and not a specific time", "We’ll reset tomorrow. No specific time yet.", "Another reset is coming today!"])("accepts %j", async text => {
      expect((await readBackupFeed(watching({ ...watch, text }), async () => codexFeed(listed), [], NOW)).notice?.expectedAt).toBe(at(17));
    });

    it.each(["Maybe we reset again tomorrow", "We might reset tomorrow", "Should we reset tomorrow?", "Another reset tomorrow?", "We won't reset tomorrow", "No reset today",
      "We will reset again soon", "Big news tomorrow", "We will likely reset tomorrow", "I think we reset tomorrow", "Hoping to reset tomorrow", "We'll try to reset tomorrow",
      "We plan to reset tomorrow", "Aiming for a reset tomorrow", "We expect to reset tomorrow", "Potential reset tomorrow", "Reset tomorrow, fingers crossed",
      "Reset tomorrow unless something breaks", "Considering a reset tomorrow", "Reset cancelled for today", "We will reset tomorrow. Maybe.",
      ...["No promises.", "If all goes well.", "... I think", "I hope.", "Likely.", "🤞", "Assuming nothing breaks.", "Not sure yet though.", "Don't quote me on it.", "Just joking."].map(doubt => `We will reset again tomorrow. ${doubt}`)])("ignores %j", async text => {
      const confirm = vi.fn();
      expect((await readBackupFeed(watching({ ...watch, text }), confirm, [], NOW)).notice).toBeNull();
      expect(confirm).not.toHaveBeenCalled();
    });

    it.each([{ reset_type: "banked" }, { expires_at: at(-1) }, { tweet_url: "https://x.com/someone/status/1" }])("ignores a watch with %j", async change => {
      expect((await readBackupFeed(watching({ ...watch, ...change }), async () => codexFeed(listed), [], NOW)).notice).toBeNull();
    });

    it.each([null, codexReset, { ...listed, scheduled_for: at(-1) }, { ...listed, announced_at: undefined }])("needs Codex Resets to schedule the same post, not %j", async other => {
      expect((await readBackupFeed(watching(watch), async () => codexFeed(other), [], NOW)).notice).toBeNull();
    });

    it("stays off a deadline NextReset withdrew", async () => {
      const withdrawn = { dataAsOf: at(0), notice: null, withdrawnDeadlines: [NOW + 17 * HOUR] };
      expect((await readBackupFeed(watching(watch), async () => codexFeed(listed), [withdrawn], NOW)).notice).toBeNull();
    });
  });

  it("rejects a stale backup and a deadline it cannot check", async () => {
    await expect(readBackupFeed(gptFeed(null, at(-2)), async () => codexFeed(null), [], NOW)).rejects.toThrow();
    await expect(readBackupFeed(gptFeed(null, "unknown"), async () => codexFeed(null), [], NOW)).rejects.toThrow();
    await expect(readBackupFeed(gptFeed(gptReset), async () => { throw new Error("offline"); }, [], NOW)).rejects.toThrow();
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
      return Response.json(hostname === "gpt-resets.com" ? gptFeed(gptReset, new Date().toISOString()) : codexFeed(codexReset));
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

  it("uses a corroborated deadline while fresh NextReset is silent, then prefers NextReset", async () => {
    nextReset = { ...feed, events: [] };
    const { harness, monitor, run } = await setup();
    await run(1);
    const firstSeenAt = monitor.status(Date.now()).notice?.firstSeenAt;
    expect(monitor.status(Date.now())).toMatchObject({ state: "scheduled", source: "GPT Resets", notice: { expectedAt: at(24) } });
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
    expect(await run(140)).toEqual(["scheduled NextReset", "scheduled GPT Resets"]);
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
    vi.mocked(fetch).mockImplementation(async input => String(input).includes("gpt-resets")
      ? Response.json(gptFeed(null, new Date().toISOString())) : new Response(null, { status: 503 }));
    await run(150);
    expect(monitor.status(Date.now())).toMatchObject({ state: "watching", source: "GPT Resets", notice: null });
    expect(signals()).toBe(4);
    await harness.lifecycle.dispose();
  });

  it.each([false, true])("signals a notice that lapses and returns between polls (backup up: %s)", async up => {
    nextReset = { ...feed, dataAsOf: new Date(NOW - 5 * 60_000).toISOString() };
    const { harness, monitor, run } = await setup();
    vi.mocked(fetch).mockImplementation(async input => String(input).includes("nextreset") ? Response.json(nextReset)
      : up ? Response.json(gptFeed(null, new Date().toISOString())) : new Response(null, { status: 503 }));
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
    expect(await run(5)).toEqual(["loading NextReset", "scheduled GPT Resets"]);
    await harness.lifecycle.dispose();
  });
});
