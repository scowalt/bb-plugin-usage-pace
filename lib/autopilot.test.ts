import { describe, expect, it } from "vitest";
import { makeAccount, NOW, at } from "../tests/usage-fixtures";
import {
  DEFAULT_BANDS_TEXT,
  GEMINI_NEON,
  OPUS,
  autopilotApplies,
  chooseExecution,
  clampEffort,
  effortForPace,
  CODEX_ASTRA,
  runnability,
  parseEffortBands,
  type AutopilotInput,
  type Runnability,
  type UsageReading,
} from "./autopilot";
import type { UsageAccount, UsageWindow } from "./usage-accounts";

const bands = parseEffortBands("").bands;
const runnable: Runnability = { runnable: true };
const bothRun = new Map([[GEMINI_NEON.providerId, runnable], [CODEX_ASTRA.providerId, runnable]]);
const machineWith = (gemini: Runnability, codex: Runnability = runnable) => new Map([[GEMINI_NEON.providerId, gemini], [CODEX_ASTRA.providerId, codex]]);
const fetchedAt = new Date(NOW).toISOString();

function weekly(usedPercent: number, resetsInHours = 84, model: string | null = null): UsageWindow {
  return { id: `weekly-${model}`, kind: "weekly", model, label: model ? `${model} · Weekly` : "Weekly limit", weekly: true, usedPercent, resetsAt: at(resetsInHours) };
}

function fiveHour(usedPercent: number, model: string | null = null): UsageWindow {
  return { id: `5h-${model}`, kind: "five-hour", model, label: model ? `${model} · 5h` : "Current session", weekly: false, usedPercent, resetsAt: at(2) };
}

function claudeAccount(key: string, windows: UsageWindow[], overrides: Partial<UsageAccount> = {}): UsageAccount {
  return makeAccount({ accountKey: key, accountEmail: `${key}@example.test`, weight: 10, windows, ...overrides });
}

function claudeAt(pace: number, extra: Partial<UsageAccount> = {}): UsageAccount[] {
  return [claudeAccount("a", [fiveHour(10), weekly(pace * 50)], extra)];
}

function geminiAccount(weeklyUsed: number, fiveHourUsed = 0, overrides: Partial<UsageAccount> = {}, resetsInHours = 84): UsageAccount {
  return makeAccount({
    id: "acp-antigravity", displayName: "Antigravity", accountKey: null, accountEmail: null,
    plan: null, planLabel: null, weight: null,
    windows: [
      { id: "0:Gemini Models: Weekly Limit", kind: "weekly", model: "Gemini", label: "Gemini Models: Weekly Limit", weekly: true, usedPercent: weeklyUsed, resetsAt: at(resetsInHours) },
      { id: "1:Gemini Models: Five Hour Limit", kind: "five-hour", model: "Gemini", label: "Gemini Models: Five Hour Limit", weekly: false, usedPercent: fiveHourUsed, resetsAt: at(2) },
      { id: "2:Claude and GPT models: Weekly Limit", kind: "weekly", model: "Claude and GPT", label: "Claude and GPT models: Weekly Limit", weekly: true, usedPercent: 99, resetsAt: at(resetsInHours) },
    ],
    ...overrides,
  });
}

function codexAccount(weeklyUsed: number, overrides: Partial<UsageAccount> = {}): UsageAccount {
  return makeAccount({
    id: "codex", displayName: "Codex", accountKey: "openai:chatgpt:c", accountEmail: "c@example.test",
    plan: { id: "prolite", multiplier: 10 }, planLabel: "Pro $100", weight: 10,
    windows: [weekly(weeklyUsed)],
    ...overrides,
  });
}

const reading = (...groups: UsageAccount[][]): UsageReading => ({ accounts: groups.flat(), fetchedAt });

function decide(usage: UsageReading | null, overrides: Partial<AutopilotInput> = {}) {
  return chooseExecution({
    usage, machine: bothRun, hostId: null, settings: { enabled: true, bands }, now: NOW,
    request: { origin: "app", requested: { providerId: "pi", model: "claude-bridge/claude-opus-5-5", reasoningLevel: null }, sources: { providerId: "client-preference", model: "client-preference", reasoningLevel: null } },
    ...overrides,
  });
}

describe("which subscription a new thread gets", () => {
  it("sends the thread to the subscription with the lower weekly pace", () => {
    const gemini = decide(reading(claudeAt(1.0), [geminiAccount(10)]));
    expect(gemini).toMatchObject({ providerId: GEMINI_NEON.providerId, model: GEMINI_NEON.model });
    expect(gemini?.reason).toContain("weekly pace 0.20× vs Claude 1.00×");
    const opus = decide(reading(claudeAt(0.4), [geminiAccount(40)]));
    expect(opus).toMatchObject({ providerId: OPUS.providerId, model: OPUS.model });
    expect(opus?.reason).toContain("weekly pace 0.40× vs Gemini 0.80×");
  });

  it("goes to Opus on a tie within 0.02", () => {
    const choice = decide(reading(claudeAt(1.0), [geminiAccount(49.5)]));
    expect(choice?.providerId).toBe(OPUS.providerId);
    expect(choice?.reason).toContain("(a tie)");
    expect(decide(reading(claudeAt(1.0), [geminiAccount(45)]))?.providerId).toBe(GEMINI_NEON.providerId);
  });

  it("goes to Opus when either usage is unknown", () => {
    const cold = decide(null);
    expect(cold).toMatchObject({ providerId: OPUS.providerId, reasoningLevel: "high" });
    expect(cold?.reason).toContain("overall pace unknown");
    const noGemini = decide(reading(claudeAt(1.0)));
    expect(noGemini?.providerId).toBe(OPUS.providerId);
    expect(noGemini?.reason).toContain("Gemini skipped (its usage is unknown)");
    const staleClaude = decide(reading(claudeAt(1.0, { stale: true }), [geminiAccount(0)]));
    expect(staleClaude?.providerId).toBe(OPUS.providerId);
    expect(staleClaude?.reason).toContain("Claude usage unknown");
  });

  it("treats a Gemini reading past its reset as unknown", () => {
    const expired = geminiAccount(0, 0, {}, -1);
    expect(decide(reading(claudeAt(1.0), [expired]))?.providerId).toBe(OPUS.providerId);
  });

  it("uses only readings available on the thread's machine (local or shared)", () => {
    const here = geminiAccount(10, 0, { hosts: [{ id: "here", name: "Here" }], observedAt: NOW - 1000 });
    const there = geminiAccount(80, 0, { hosts: [{ id: "there", name: "There" }], observedAt: NOW });
    const localClaude = claudeAccount("local", [fiveHour(10), weekly(50)], { hosts: [{ id: "here", name: "Here" }] });
    const choice = decide(reading([localClaude], [there, here]), { hostId: "here" });
    expect(choice?.providerId).toBe(GEMINI_NEON.providerId);
    expect(choice?.reason).toContain("weekly pace 0.20× vs Claude 1.00×");
  });

  it("ignores another machine's Claude subscription when choosing for a host", () => {
    const localClaude = claudeAccount("local", [fiveHour(10), weekly(40)], { hosts: [{ id: "beegent", name: "beegent" }] });
    const remoteClaude = claudeAccount("remote", [fiveHour(10), weekly(90)], { hosts: [{ id: "mac", name: "mac" }] });
    const localGemini = geminiAccount(55, 0, { hosts: [{ id: "beegent", name: "beegent" }] });
    const choice = decide(reading([localClaude, remoteClaude], [localGemini]), { hostId: "beegent" });
    expect(choice?.providerId).toBe(OPUS.providerId);
    expect(choice?.reason).toContain("weekly pace 0.80× vs Gemini 1.10×");
  });

  it("includes shared Claude subscriptions alongside host-local ones", () => {
    const localClaude = claudeAccount("local", [fiveHour(10), weekly(60)], { hosts: [{ id: "beelink", name: "beelink" }] });
    const sharedClaude = claudeAccount("shared", [fiveHour(10), weekly(20)], {
      hosts: [],
      sources: [{ pluginId: "claude-accounts", label: "Claude Accounts", resourceId: "shared-b", scope: { kind: "shared" } }],
    });
    const localGemini = geminiAccount(50, 0, { hosts: [{ id: "beelink", name: "beelink" }] });
    const choice = decide(reading([localClaude, sharedClaude], [localGemini]), { hostId: "beelink" });
    expect(choice?.providerId).toBe(OPUS.providerId);
    expect(choice?.reason).toContain("weekly pace 0.80× vs Gemini 1.00×");
  });

  it("does not count an account that is signed out on the target machine", () => {
    const sharedSource = [{ pluginId: "claude-accounts", label: "Claude Accounts", resourceId: "shared", scope: { kind: "shared" as const } }];
    const shared = { hosts: [], sources: sharedSource };
    const a = claudeAccount("a", [fiveHour(10), weekly(97, 5.04)], shared);
    const c = claudeAccount("c", [fiveHour(10), weekly(92, 39.1)], shared);
    const b = claudeAccount("b", [fiveHour(10), weekly(11, 75.6)], { ...shared, signedOutHosts: [{ id: "beelink", name: "beelink", status: "unauthenticated" }] });
    const there = decide(reading([a, b, c]), { hostId: "beelink" });
    expect(there?.reason).toContain("all skipped (Claude: weekly 95% used");
    expect(there?.reasoningLevel).toBe("medium");
    const elsewhere = decide(reading([a, b, c]), { hostId: "mac" });
    expect(elsewhere?.reason).not.toContain("Claude: weekly");
    expect(elsewhere?.reasoningLevel).toBe("xhigh");
  });

  it("does not borrow another machine's Gemini reading when the target host has none", () => {
    const localClaude = claudeAccount("local", [fiveHour(10), weekly(50)], { hosts: [{ id: "beegent", name: "beegent" }] });
    const remoteGemini = geminiAccount(0, 0, { hosts: [{ id: "mac", name: "mac" }] });
    const choice = decide(reading([localClaude], [remoteGemini]), { hostId: "beegent" });
    expect(choice?.providerId).toBe(OPUS.providerId);
    expect(choice?.reason).toContain("Gemini skipped (its usage is unknown)");
  });

  it("weights Claude accounts by plan weight, as the pool does", () => {
    const big = claudeAccount("big", [weekly(25)], { weight: 10 });
    const small = claudeAccount("small", [weekly(100)], { weight: 1 });
    const choice = decide(reading([big, small], [geminiAccount(40)]));
    expect(choice?.providerId).toBe(OPUS.providerId);
    expect(choice?.reason).toContain("weekly pace 0.64× vs Gemini 0.80×");
  });
});

describe("skipping a subscription", () => {
  it("skips Claude at 90% weekly, and not at 89%", () => {
    const busy = [geminiAccount(60)];
    expect(decide(reading([claudeAccount("a", [weekly(90)])], busy))?.reason).toContain("Claude skipped (weekly 90% used)");
    expect(decide(reading([claudeAccount("a", [weekly(90)])], busy))?.providerId).toBe(GEMINI_NEON.providerId);
    const below = decide(reading([claudeAccount("a", [weekly(89, 1)])], busy));
    expect(below?.providerId).toBe(OPUS.providerId);
    expect(below?.reason).not.toContain("Claude skipped");
  });

  it("keeps Claude until 100% weekly while a saved reset can clear it", () => {
    const busy = [geminiAccount(60)];
    const saved = (used: number) => claudeAccount("a", [{ ...weekly(used, 30), savedResetExpiresAt: at(10) }]);
    const at95 = decide(reading([saved(95)], busy));
    expect(at95?.providerId).toBe(OPUS.providerId);
    expect(at95?.reason).toMatch(/; Claude paced to use a saved reset by (\w{3} )?\d\d:\d\d$/u);
    expect(decide(reading([saved(100)], busy))?.reason).toContain("Claude skipped (weekly 100% used)");
  });

  it("paces Claude to the saved reset's expiry, raising effort to use it", () => {
    expect(decide(reading([claudeAccount("a", [weekly(70, 60)])]))?.reasoningLevel).toBe("medium");
    expect(decide(reading([claudeAccount("a", [{ ...weekly(70, 60), savedResetExpiresAt: at(12) }])]))?.reasoningLevel).toBe("xhigh");
  });

  it("skips Claude only when every account's 5h window is at 85% or more", () => {
    const busy = [geminiAccount(60)];
    const both = [claudeAccount("a", [fiveHour(85), weekly(50)]), claudeAccount("b", [fiveHour(99), weekly(50)])];
    const choice = decide(reading(both, busy));
    expect(choice?.providerId).toBe(GEMINI_NEON.providerId);
    expect(choice?.reason).toContain("5h window at 85% or more on every account");
    const one = [claudeAccount("a", [fiveHour(85), weekly(50)]), claudeAccount("b", [fiveHour(84), weekly(50)])];
    expect(decide(reading(one, busy))?.providerId).toBe(OPUS.providerId);
    const noFiveHour = [claudeAccount("a", [fiveHour(99), weekly(50)]), claudeAccount("b", [weekly(50)])];
    expect(decide(reading(noFiveHour, busy))?.providerId).toBe(OPUS.providerId);
  });

  it("skips Claude when every account is out of weekly quota", () => {
    const spent = [claudeAccount("a", [weekly(100)]), claudeAccount("b", [weekly(100)])];
    expect(decide(reading(spent, [geminiAccount(60)]))?.providerId).toBe(GEMINI_NEON.providerId);
  });

  it("skips Gemini at 85% on its 5h window and at 90% weekly, not below", () => {
    const claude = claudeAt(1.0);
    const fiveHourSkip = decide(reading(claude, [geminiAccount(10, 85)]));
    expect(fiveHourSkip?.providerId).toBe(OPUS.providerId);
    expect(fiveHourSkip?.reason).toContain("Gemini skipped (5h window 85% used)");
    const weeklySkip = decide(reading(claude, [geminiAccount(90)]));
    expect(weeklySkip?.providerId).toBe(OPUS.providerId);
    expect(weeklySkip?.reason).toContain("Gemini skipped (weekly 90% used)");
    expect(decide(reading(claude, [geminiAccount(10, 84)]))?.providerId).toBe(GEMINI_NEON.providerId);
  });

  it("goes to Opus when both are skipped", () => {
    const choice = decide(reading([claudeAccount("a", [weekly(95)])], [geminiAccount(95)]));
    expect(choice?.providerId).toBe(OPUS.providerId);
    expect(choice?.reason).toContain("all skipped (Claude: weekly 95% used; Codex: its usage is unknown; Gemini: weekly 95% used)");
  });

  it("goes to Opus when Gemini Neon cannot start on the machine", () => {
    const blocked: Runnability = { runnable: false, reason: "Antigravity is not available on this machine", settled: true };
    const choice = decide(reading(claudeAt(1.0), [geminiAccount(0)]), { machine: machineWith(blocked) });
    expect(choice?.providerId).toBe(OPUS.providerId);
    expect(choice?.reason).toContain("Gemini skipped (Antigravity is not available on this machine)");
  });
});

describe("early in a window", () => {
  it("uses used ÷ elapsed with elapsed floored at 5% when the ratio is null", () => {
    const early = geminiAccount(2, 0, {}, 167.9);
    const choice = decide(reading(claudeAt(1.0), [early]));
    expect(choice?.providerId).toBe(GEMINI_NEON.providerId);
    expect(choice?.reason).toContain("weekly pace 0.40× vs Claude 1.00×");
  });

  it("reads a Gemini account at 0% as pace 0", () => {
    const choice = decide(reading(claudeAt(1.0), [geminiAccount(0, 0, {}, 167.99)]));
    expect(choice?.reason).toContain("weekly pace 0.00× vs Claude 1.00×");
  });

  it("applies the same floor to an early Claude window", () => {
    const claude = [claudeAccount("a", [weekly(2, 167.9)])];
    const choice = decide(reading(claude, [geminiAccount(30)]));
    expect(choice?.providerId).toBe(OPUS.providerId);
    expect(choice?.reason).toContain("weekly pace 0.40× vs Gemini 0.60×");
  });

  it("does not put threads at max effort right after a usage reset", () => {
    const freshClaude = [claudeAccount("a", [fiveHour(0), weekly(0, 167.9)])];
    const freshGemini = [geminiAccount(0, 0, {}, 167.9)];
    const bothFresh = decide(reading(freshClaude, freshGemini));
    expect(bothFresh?.reasoningLevel).toBe("high");
    expect(bothFresh?.reason).toContain("overall pace unknown");

    const claudeOnlyFresh = decide(reading(freshClaude));
    expect(claudeOnlyFresh?.reasoningLevel).toBe("high");
    expect(claudeOnlyFresh?.reason).toContain("overall pace unknown");

    const mixed = decide(reading([claudeAccount("fresh", [fiveHour(0), weekly(0, 167.9)]), claudeAccount("mid", [fiveHour(10), weekly(55)])]));
    expect(mixed?.reasoningLevel).toBe("medium");
    expect(mixed?.reason).toContain("overall pace 1.10×");
  });
});

describe("effort", () => {
  const atOverallPace = (overall: number) => decide(reading(claudeAt(overall), [geminiAccount(overall * 50)]));

  it.each([
    [0.5, "max"],
    [0.8, "xhigh"],
    [0.95, "high"],
    [1.1, "medium"],
    [1.7, "low"],
  ])("gives Opus %s× overall pace effort %s", (overall, level) => {
    const choice = atOverallPace(overall);
    expect(choice?.providerId).toBe(OPUS.providerId);
    expect(choice?.reasoningLevel).toBe(level);
  });

  it.each([
    [0.69, "max"],
    [0.7, "xhigh"],
    [0.89, "xhigh"],
    [0.9, "high"],
    [0.99, "high"],
    [1.0, "medium"],
    [1.19, "medium"],
    [1.2, "low"],
    [null, "high"],
  ])("puts %s× in the %s band", (overall, level) => {
    expect(effortForPace(bands, overall)).toBe(level);
  });

  it("clamps max to xhigh on Gemini Neon and says so", () => {
    const choice = decide(reading(claudeAt(0.6), [geminiAccount(0)]));
    expect(choice?.providerId).toBe(GEMINI_NEON.providerId);
    expect(choice?.reasoningLevel).toBe("xhigh");
    expect(choice?.reason).toContain("effort xhigh (max is not offered) at overall pace 0.55×");
  });

  it("weighs the two paces by plan for effort and falls back to Claude alone", () => {
    const both = decide(reading(claudeAt(0.8), [geminiAccount(60)]));
    expect(both?.providerId).toBe(OPUS.providerId);
    expect(both?.reasoningLevel).toBe("xhigh");
    expect(both?.reason).toContain("overall pace 0.84×");
    const alone = decide(reading(claudeAt(0.8)));
    expect(alone?.reasoningLevel).toBe("xhigh");
    expect(alone?.reason).toContain("overall pace 0.80×");
  });

  it("averages per-subscription paces for effort instead of provider buckets", () => {
    const claudeSubs = [
      claudeAccount("a", [fiveHour(10), weekly(30)]),
      claudeAccount("b", [fiveHour(10), weekly(30)]),
      claudeAccount("c", [fiveHour(10), weekly(30)]),
    ];
    const choice = decide(reading(claudeSubs, [geminiAccount(70)]));
    expect(choice?.providerId).toBe(OPUS.providerId);
    expect(choice?.reasoningLevel).toBe("max");
    expect(choice?.reason).toContain("overall pace 0.63×");
  });

  it("counts each Claude subscription by its plan, so a Max 20x weighs ten $20 Google plans", () => {
    const claudeSubs = [
      claudeAccount("a", [fiveHour(10), weekly(50)]),
      claudeAccount("b", [fiveHour(10), weekly(15)]),
      claudeAccount("c", [fiveHour(10), weekly(60)]),
    ];
    const earlyGemini = geminiAccount(25, 0, {}, 160);
    const choice = decide(reading(claudeSubs, [earlyGemini]));
    expect(choice?.providerId).toBe(OPUS.providerId);
    expect(choice?.reasoningLevel).toBe("high");
    expect(choice?.reason).toContain("Gemini 5.25×");
    expect(choice?.reason).toContain("overall pace 0.98×");
    const pro = decide(reading([claudeAccount("p", [fiveHour(10), weekly(20)], { weight: 1 })], [geminiAccount(80)]));
    expect(pro?.reason).toContain("overall pace 1.00×");
  });

  it("leaves a skipped subscription out of the overall pace", () => {
    const withoutAntigravity = decide(reading(claudeAt(0.8), [geminiAccount(60)]), { machine: machineWith({ runnable: false, reason: "Antigravity is not available on this machine", settled: true }) });
    expect(withoutAntigravity?.providerId).toBe(OPUS.providerId);
    expect(withoutAntigravity?.reasoningLevel).toBe("xhigh");
    expect(withoutAntigravity?.reason).toContain("overall pace 0.80×");
    const gated = decide(reading(claudeAt(0.8), [geminiAccount(60, 90)]));
    expect(gated?.reasoningLevel).toBe("xhigh");
    const claudeGated = decide(reading([claudeAccount("a", [fiveHour(10), weekly(95)])], [geminiAccount(30)]));
    expect(claudeGated?.providerId).toBe(GEMINI_NEON.providerId);
    expect(claudeGated?.reasoningLevel).toBe("xhigh");
    expect(claudeGated?.reason).toContain("overall pace 0.60×");
  });

  it("uses both known paces when both subscriptions are skipped", () => {
    const choice = decide(reading([claudeAccount("a", [fiveHour(10), weekly(95)])], [geminiAccount(60)]), { machine: machineWith({ runnable: false, reason: "no Antigravity", settled: true }) });
    expect(choice?.providerId).toBe(OPUS.providerId);
    expect(choice?.reasoningLevel).toBe("low");
  });

  it("uses Gemini alone when Claude is unknown", () => {
    const choice = decide(reading(claudeAt(1.0, { stale: true }), [geminiAccount(50)]));
    expect(choice?.reasoningLevel).toBe("medium");
  });

  it("uses high when no pace is known", () => {
    expect(decide(reading([]))?.reasoningLevel).toBe("high");
  });

  it("follows the configured bands", () => {
    const custom = parseEffortBands("1.5=low,high").bands;
    expect(effortForPace(custom, 1.4)).toBe("low");
    expect(effortForPace(custom, 1.5)).toBe("high");
    expect(decide(reading(claudeAt(1.0)), { settings: { enabled: true, bands: custom } })?.reasoningLevel).toBe("low");
  });

  it("clamps to the nearest lower level a model has", () => {
    expect(clampEffort(GEMINI_NEON, "max")).toBe("xhigh");
    expect(clampEffort(GEMINI_NEON, "low")).toBe("low");
    expect(clampEffort(OPUS, "max")).toBe("max");
    expect(clampEffort({ ...OPUS, efforts: ["low", "high"] }, "medium")).toBe("low");
    expect(clampEffort({ ...OPUS, efforts: ["medium", "high"] }, "low")).toBe("medium");
  });
});

describe("Codex Astra", () => {
  it("gets the thread when its weekly pace is the lowest of the three", () => {
    const choice = decide(reading(claudeAt(1.0), [geminiAccount(45)], [codexAccount(20)]));
    expect(choice).toMatchObject({ providerId: "codex", model: "gpt-6.3-astra" });
    expect(choice?.reason).toMatch(/^Astra: weekly pace 0\.40× vs Claude 1\.00×, Gemini 0\.90×;/u);
  });

  it("loses to whichever of the others has the lowest pace", () => {
    expect(decide(reading(claudeAt(0.5), [geminiAccount(45)], [codexAccount(30)]))?.providerId).toBe(OPUS.providerId);
    const gemini = decide(reading(claudeAt(1.0), [geminiAccount(10)], [codexAccount(30)]));
    expect(gemini?.providerId).toBe(GEMINI_NEON.providerId);
    expect(gemini?.reason).toContain("weekly pace 0.20× vs Claude 1.00×, Codex 0.60×");
  });

  it("breaks a tie for Opus first, then Codex, then Gemini", () => {
    expect(decide(reading(claudeAt(0.6), [geminiAccount(30)], [codexAccount(30)]))?.providerId).toBe(OPUS.providerId);
    const codex = decide(reading(claudeAt(1.0), [geminiAccount(30)], [codexAccount(30.5)]));
    expect(codex?.providerId).toBe(CODEX_ASTRA.providerId);
    expect(codex?.reason).toContain("Gemini 0.60× (a tie)");
     const nearLowest = decide(reading(claudeAt(0.5), [geminiAccount(23.5)], [codexAccount(24.25)]));
    expect(nearLowest?.providerId).toBe(CODEX_ASTRA.providerId);
    expect(nearLowest?.reason).toContain("vs Claude 0.50×, Gemini 0.47× (a tie)");
  });

  it("is skipped where Codex cannot start, and the next lowest pace wins", () => {
    const blocked = { runnable: false, reason: "Codex is not available on this machine", settled: true } as const;
    const choice = decide(reading(claudeAt(1.0), [geminiAccount(45)], [codexAccount(10)]), { machine: machineWith(runnable, blocked) });
    expect(choice?.providerId).toBe(GEMINI_NEON.providerId);
    expect(choice?.reason).toContain("Codex skipped (Codex is not available on this machine)");
  });

  it("is skipped on a machine with no Codex subscription of its own, such as one signed in with an API key", () => {
    const subscription = codexAccount(10, { hosts: [{ id: "beegent", name: "beegent" }] });
    const apiKey = codexAccount(0, { hosts: [{ id: "minith", name: "minith" }], status: "error", windows: [], accountKey: null, observedAt: null, stale: true });
    const sharedClaude = (host: string) => claudeAt(1.0, { hosts: [{ id: host, name: host }] });
    const onMinith = decide(reading(sharedClaude("minith"), [subscription, apiKey]), { hostId: "minith" });
    expect(onMinith?.providerId).toBe(OPUS.providerId);
    expect(onMinith?.reason).toContain("Codex skipped (its usage is unknown)");
    expect(decide(reading(sharedClaude("beegent"), [subscription, apiKey]), { hostId: "beegent" })?.providerId).toBe(CODEX_ASTRA.providerId);
  });

  it("is skipped at 90% weekly, not at 89%", () => {
    const early = (used: number) => codexAccount(used, { windows: [weekly(used, 6)] });
    expect(decide(reading(claudeAt(1.7), [early(90)]))?.reason).toContain("Codex skipped (weekly 90% used)");
    expect(decide(reading(claudeAt(1.7), [early(89)]))?.providerId).toBe(CODEX_ASTRA.providerId);
  });

  it("offers max effort, and counts its pace by plan weight for effort", () => {
    const choice = decide(reading(claudeAt(0.6), [codexAccount(20)]));
    expect(choice).toMatchObject({ providerId: CODEX_ASTRA.providerId, reasoningLevel: "max" });
    expect(choice?.reason).toContain("effort max at overall pace 0.50×");
    const busier = decide(reading(claudeAt(1.4), [codexAccount(45)]));
    expect(busier).toMatchObject({ providerId: CODEX_ASTRA.providerId, reasoningLevel: "medium" });
    expect(busier?.reason).toContain("overall pace 1.15×");
  });

  it("never starts a thread at ultra or persistent, which bb cannot delegate for", () => {
    for (const level of ["ultra", "persistent"]) {
      const choice = decide(reading(claudeAt(1.0), [codexAccount(20)]), { request: { origin: "cli", requested: { providerId: null, model: null, reasoningLevel: level }, sources: { providerId: null, model: null, reasoningLevel: "explicit" } } });
      expect(choice?.providerId).toBe(CODEX_ASTRA.providerId);
      expect(choice?.reasoningLevel).toBe("xhigh");
      expect(choice?.reason).toContain("effort xhigh at overall pace 0.70×");
    }
  });
});

describe("effort band text", () => {
  it("parses the default", () => {
    const parsed = parseEffortBands(DEFAULT_BANDS_TEXT);
    expect(parsed.warning).toBeNull();
    expect(parsed.bands).toEqual({
      steps: [{ below: 0.7, level: "max" }, { below: 0.9, level: "xhigh" }, { below: 1, level: "high" }, { below: 1.2, level: "medium" }],
      rest: "low",
    });
  });

  it("accepts spaces and a lone level", () => {
    expect(parseEffortBands(" 2 = low , high ").bands).toEqual({ steps: [{ below: 2, level: "low" }], rest: "high" });
    expect(parseEffortBands("medium").bands).toEqual({ steps: [], rest: "medium" });
  });

  it("treats empty text as the default without a warning", () => {
    expect(parseEffortBands("  ")).toEqual({ bands: parseEffortBands(DEFAULT_BANDS_TEXT).bands, warning: null });
  });

  it.each([
    ["no final level", "0.7=max,0.9=xhigh"],
    ["an unknown level", "0.7=huge,low"],
    ["a bad number", "abc=max,low"],
    ["a zero threshold", "0=max,low"],
    ["thresholds out of order", "0.9=high,0.7=max,low"],
    ["a repeated threshold", "0.9=high,0.9=max,low"],
    ["a missing level", "0.7=,low"],
    ["extra equals signs", "0.7=max=low,low"],
  ])("falls back to the defaults with a warning for %s", (_name, text) => {
    const parsed = parseEffortBands(text);
    expect(parsed.bands).toEqual(parseEffortBands(DEFAULT_BANDS_TEXT).bands);
    expect(parsed.warning).toContain(text);
    expect(parsed.warning).toContain(DEFAULT_BANDS_TEXT);
  });
});

describe("which requests autopilot covers", () => {
  const request = (origin: string, providerId: string | null, model: string | null, source: string | null = null) => ({
    origin, requested: { providerId, model, reasoningLevel: null },
    sources: { providerId: providerId === null ? null : source, model: model === null ? null : source, reasoningLevel: null },
  });

  it("covers composer threads whatever the remembered model", () => {
    for (const source of [null, "client-preference"]) {
      expect(autopilotApplies({ enabled: true }, request("app", "claude-code", "sonnet", source))).toBe(true);
      expect(decide(reading(claudeAt(1.0)), { request: request("app", "claude-code", "sonnet", source) })).not.toBeNull();
    }
  });

  it("leaves a composer thread alone when someone or a plugin named its model", () => {
    expect(autopilotApplies({ enabled: true }, request("app", "claude-code", "sonnet", "explicit"))).toBe(false);
    expect(decide(reading(claudeAt(1.0)), { request: request("app", "claude-code", "sonnet", "explicit") })).toBeNull();
    const providerOnly = { ...request("app", "pi", "claude-bridge/claude-opus-5-5", "client-preference"), sources: { providerId: "explicit", model: "client-preference", reasoningLevel: null } };
    expect(autopilotApplies({ enabled: true }, providerOnly)).toBe(false);
  });

  it("covers other origins only when they name no provider and no model", () => {
    for (const origin of ["cli", "plugin", "sdk"]) {
      expect(autopilotApplies({ enabled: true }, request(origin, null, null))).toBe(true);
      expect(autopilotApplies({ enabled: true }, request(origin, "pi", null))).toBe(false);
      expect(autopilotApplies({ enabled: true }, request(origin, null, "gemini-4-neon"))).toBe(false);
      expect(autopilotApplies({ enabled: true }, request(origin, "pi", "claude-bridge/claude-opus-5-5"))).toBe(false);
    }
    expect(decide(reading(claudeAt(1.0)), { request: request("cli", "codex", null) })).toBeNull();
    expect(decide(reading(claudeAt(1.0)), { request: request("plugin", null, "gpt-5") })).toBeNull();
  });

  it("covers a spawn that names only an effort, and keeps that effort", () => {
    const named = (reasoningLevel: string, origin = "cli") => ({ origin, requested: { providerId: null, model: null, reasoningLevel }, sources: { providerId: null, model: null, reasoningLevel: "explicit" } });
    const opus = decide(reading(claudeAt(0.4), [geminiAccount(40)]), { request: named("low") });
    expect(opus).toMatchObject({ providerId: OPUS.providerId, reasoningLevel: "low" });
    expect(opus?.reason).toContain("effort low as requested");
    const gemini = decide(reading(claudeAt(1.0), [geminiAccount(10)]), { request: named("max") });
    expect(gemini).toMatchObject({ providerId: GEMINI_NEON.providerId, reasoningLevel: "xhigh" });
    expect(gemini?.reason).toContain("effort xhigh (max is not offered) as requested");
    expect(decide(reading(claudeAt(1.0)), { request: named("bogus") })?.reasoningLevel).toBe("medium");
    expect(decide(reading(claudeAt(1.0)), { request: named("low", "app") })?.reasoningLevel).toBe("medium");
  });

  it("chooses nothing when autopilot is off", () => {
    expect(decide(reading(claudeAt(1.0)), { settings: { enabled: false, bands }, request: request("app", null, null) })).toBeNull();
  });
});

describe("runnability", () => {
  const listed = { modelLoadError: null, models: [{ model: "gemini-4-argon" }, { model: GEMINI_NEON.model }] };
  const available = new Map([[GEMINI_NEON.providerId, true]]);

  it("is runnable when the provider is available and lists the model", () => {
    expect(runnability(GEMINI_NEON, available, listed, "Mac")).toEqual({ runnable: true });
  });

  it.each([
    ["providers unreadable", null, listed, "could not check Antigravity on Mac", false],
    ["provider missing", new Map(), listed, "Antigravity is not available on Mac", true],
    ["provider disabled", new Map([[GEMINI_NEON.providerId, false]]), listed, "Antigravity is not available on Mac", true],
    ["catalog unreadable", available, null, "could not list Antigravity's models on Mac", false],
    ["model load error", available, { modelLoadError: { code: "missing_executable" }, models: [] }, "Antigravity cannot start on Mac (missing_executable)", false],
    ["model load error with detail", available, { modelLoadError: { code: "failed", detail: "Host is not connected" }, models: [] }, "Antigravity cannot start on Mac (failed: Host is not connected)", false],
    ["model not listed", available, { modelLoadError: null, models: [{ model: "gemini-4-argon" }] }, "Antigravity does not list gemini-4-neon on Mac", true],
  ] as const)("is not runnable when %s", (_name, providers, catalog, reason, settled) => {
    expect(runnability(GEMINI_NEON, providers, catalog, "Mac")).toEqual({ runnable: false, reason, settled });
  });
});
