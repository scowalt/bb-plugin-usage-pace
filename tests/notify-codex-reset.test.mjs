import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));
const post = {
  postId: "2137685978311720999", url: "https://x.com/i/status/2137685978311720999",
  postedAt: "2026-12-28T23:03:48.000Z", detectedAt: "2026-12-28T23:04:11.829Z", resetType: "automatic",
};
const watching = { state: "watching", lastCheck: "2026-12-28T23:10:34Z", notice: null };
const scheduled = { ...watching, state: "scheduled", notice: {
  expectedAt: "2026-12-29T00:00:00Z", sourceUrl: `https://x.com/thsottiaux/status/${post.postId}`,
} };
let directory;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "reset-alerts-"));
  vi.stubEnv("STATE_DIRECTORY", directory);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(watching.lastCheck));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  await rm(directory, { recursive: true });
});

async function poll(report = watching, resets = [post]) {
  vi.resetModules();
  const alerts = [];
  execFileSync.mockImplementation((command, args) => {
    if (command === "bb") return JSON.stringify(report);
    if (command === "alert") alerts.push(args);
  });
  vi.stubGlobal("fetch", vi.fn(async () => resets ? Response.json({ resets }) : new Response(null, { status: 503 })));
  const result = await import("../scripts/notify-codex-reset.mjs").then(() => "ok", error => error.message);
  return { alerts, result };
}

test("a new automatic post gets one unverified P2, then clears on expiry", async () => {
  const { alerts } = await poll();
  expect(alerts).toHaveLength(1);
  expect(alerts[0]).toEqual(expect.arrayContaining(["raise", "P2", post.url]));
  expect(alerts[0].join(" ")).toMatch(/unverified.*already/i);
  expect(fetch).toHaveBeenCalledWith("https://tokenusage.dev/api/resets", expect.objectContaining({
    signal: expect.any(AbortSignal), headers: expect.objectContaining({ "User-Agent": expect.stringContaining("UsagePace") }),
  }));
  expect(await poll()).toEqual({ alerts: [], result: "ok" });
  vi.setSystemTime(new Date("2026-12-28T23:35:00Z"));
  expect((await poll()).alerts).toEqual([["clear", "--key", alerts[0][2]]]);
});

test("ignores old, future, banked and mismatched posts", async () => {
  expect(await poll(watching, [null, { ...post, postedAt: "2026-12-27T01:21:52Z" },
    { ...post, postedAt: "2026-12-29T01:21:52Z" }, { ...post, resetType: "banked" },
    { ...post, postId: "2136995950824673692" }, { ...post, url: "https://example.com/" },
  ])).toEqual({ alerts: [], result: "ok" });
});

test("a verified deadline suppresses the post even after the deadline clears", async () => {
  const { alerts, result } = await poll(scheduled, null);
  expect(result).toBe("ok");
  expect(alerts).toHaveLength(1);
  expect(alerts[0]).toContain(scheduled.notice.sourceUrl);
  expect((await poll(scheduled)).alerts).toEqual([]);
  expect((await poll()).alerts).toEqual([["clear", "--key", alerts[0][2]]]);
});

test("only the newest post alerts, survives a feed error and clears on removal without replay", async () => {
  const older = { ...post, postId: "2136995950824673692", url: "https://x.com/i/status/2136995950824673692", postedAt: "2026-12-28T23:00:00Z" };
  const { alerts } = await poll(watching, [older, post]);
  expect(alerts).toHaveLength(1);
  expect(alerts[0]).toContain(post.url);
  expect(await poll(watching, null)).toEqual({ alerts: [], result: "ok" });
  expect((await poll(watching, [older])).alerts).toEqual([["clear", "--key", alerts[0][2]]]);
  expect(await poll()).toEqual({ alerts: [], result: "ok" });
});

test("a deadline replaces a heads-up for the same post", async () => {
  const { alerts } = await poll();
  const next = await poll(scheduled);
  expect(next.alerts).toHaveLength(2);
  expect(next.alerts[0]).toContain(scheduled.notice.sourceUrl);
  expect(next.alerts[1]).toEqual(["clear", "--key", alerts[0][2]]);
});

test("both qualifies despite an unavailable monitor, disabled clears and stops fetching", async () => {
  const { alerts, result } = await poll({ ...watching, state: "unavailable" }, [{ ...post, resetType: "both" }]);
  expect(result).toMatch(/unavailable/);
  expect(alerts).toHaveLength(1);
  expect(alerts[0]).toContain(post.url);
  expect((await poll({ state: "disabled" })).alerts).toEqual([["clear", "--key", alerts[0][2]]]);
  expect(fetch).not.toHaveBeenCalled();
  expect((await poll()).alerts).toEqual([]);
});
