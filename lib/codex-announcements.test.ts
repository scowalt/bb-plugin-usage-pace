import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { at, HOUR, makeAccount, NOW } from "../tests/usage-fixtures";
import { activeNotice, readResetFeed, withCodexReset } from "./codex-announcements";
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
