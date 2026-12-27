import { describe, expect, it } from "vitest";
import { makeAccount, NOW, at } from "../tests/usage-fixtures";
import {
  DEFAULT_BANDS_TEXT,
  OPUS,
  autopilotApplies,
  chooseExecution,
  chooseSubagentEffort,
  chooseTurnEffort,
  clampEffort,
  effortForPressure,
  CODEX_ASTRA,
  runnability,
  runningEfforts,
  parseEffortBands,
  type AutopilotInput,
  type Runnability,
  type UsageReading,
} from "./autopilot";
import type { UsageAccount, UsageWindow } from "./usage-accounts";

const bands = parseEffortBands("").bands;
const runnable: Runnability = { runnable: true };
const machineWith = (codex: Runnability) => new Map([[CODEX_ASTRA.providerId, codex]]);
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

function idleAntigravityAccount(): UsageAccount {
  return makeAccount({
    id: "acp-antigravity", displayName: "Antigravity", accountKey: null, accountEmail: null,
    plan: null, planLabel: null, weight: null,
    windows: [
      { id: "0:Gemini Models: Weekly Limit", kind: "weekly", model: "Gemini", label: "Gemini Models: Weekly Limit", weekly: true, usedPercent: 0, resetsAt: at(84) },
      { id: "1:Gemini Models: Five Hour Limit", kind: "five-hour", model: "Gemini", label: "Gemini Models: Five Hour Limit", weekly: false, usedPercent: 0, resetsAt: at(2) },
      { id: "2:Claude and GPT models: Weekly Limit", kind: "weekly", model: "Claude and GPT", label: "Claude and GPT models: Weekly Limit", weekly: true, usedPercent: 0, resetsAt: at(84) },
    ],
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

const codexPlus = { plan: { id: "plus", multiplier: 1 }, planLabel: "Plus", weight: 1 };

const reading = (...groups: UsageAccount[][]): UsageReading => ({ accounts: groups.flat(), fetchedAt });

function decide(usage: UsageReading | null, overrides: Partial<AutopilotInput> = {}) {
  return chooseExecution({
    usage, machine: machineWith(runnable), hostId: null, settings: { enabled: true, bands }, now: NOW,
    request: { origin: "app", parentThreadId: null, requested: { providerId: "pi", model: "claude-bridge/claude-opus-5-5", reasoningLevel: null }, sources: { providerId: "client-preference", model: "client-preference", reasoningLevel: null } },
    ...overrides,
  });
}

describe("which subscription a new thread gets", () => {
  it("sends the thread to the subscription with the lower weekly pace", () => {
    const codex = decide(reading(claudeAt(1.0), [codexAccount(10)]));
    expect(codex).toMatchObject({ providerId: CODEX_ASTRA.providerId, model: CODEX_ASTRA.model });
    expect(codex?.reason).toContain("weekly pace 0.20× vs Claude 1.00×");
    const opus = decide(reading(claudeAt(0.4), [codexAccount(40)]));
    expect(opus).toMatchObject({ providerId: OPUS.providerId, model: OPUS.model });
    expect(opus?.reason).toContain("weekly pace 0.40× vs Codex 0.80×");
  });

  it("goes to Opus on a tie within 0.02", () => {
    const choice = decide(reading(claudeAt(1.0), [codexAccount(49.5)]));
    expect(choice?.model).toBe(OPUS.model);
    expect(choice?.reason).toContain("(a tie)");
    expect(decide(reading(claudeAt(1.0), [codexAccount(45)]))?.model).toBe(CODEX_ASTRA.model);
  });

  it("goes to Opus when either usage is unknown", () => {
    const cold = decide(null);
    expect(cold).toMatchObject({ providerId: OPUS.providerId, model: OPUS.model, reasoningLevel: "high" });
    expect(cold?.reason).toContain("budget unknown");
    const noCodex = decide(reading(claudeAt(1.0)));
    expect(noCodex?.model).toBe(OPUS.model);
    expect(noCodex?.reason).toContain("Codex skipped (its usage is unknown)");
    const staleClaude = decide(reading(claudeAt(1.0, { stale: true }), [codexAccount(0)]));
    expect(staleClaude?.model).toBe(OPUS.model);
    expect(staleClaude?.reason).toContain("Claude usage unknown");
  });

  it("treats a Codex reading past its reset as unknown", () => {
    const expired = codexAccount(0, { windows: [weekly(0, -1)] });
    expect(decide(reading(claudeAt(1.0), [expired]))?.model).toBe(OPUS.model);
  });

  it("uses only readings available on the thread's machine (local or shared)", () => {
    const here = codexAccount(10, { hosts: [{ id: "here", name: "Here" }], observedAt: NOW - 1000 });
    const there = codexAccount(80, { accountKey: "openai:chatgpt:there", hosts: [{ id: "there", name: "There" }], observedAt: NOW });
    const localClaude = claudeAccount("local", [fiveHour(10), weekly(50)], { hosts: [{ id: "here", name: "Here" }] });
    const choice = decide(reading([localClaude], [there, here]), { hostId: "here" });
    expect(choice?.model).toBe(CODEX_ASTRA.model);
    expect(choice?.reason).toContain("weekly pace 0.20× vs Claude 1.00×");
  });

  it("ignores another machine's Claude subscription when choosing for a host", () => {
    const localClaude = claudeAccount("local", [fiveHour(10), weekly(40)], { hosts: [{ id: "beegent", name: "beegent" }] });
    const remoteClaude = claudeAccount("remote", [fiveHour(10), weekly(90)], { hosts: [{ id: "mac", name: "mac" }] });
    const localCodex = codexAccount(55, { hosts: [{ id: "beegent", name: "beegent" }] });
    const choice = decide(reading([localClaude, remoteClaude], [localCodex]), { hostId: "beegent" });
    expect(choice?.model).toBe(OPUS.model);
    expect(choice?.reason).toContain("weekly pace 0.80× vs Codex 1.10×");
  });

  it("includes shared Claude subscriptions alongside host-local ones", () => {
    const localClaude = claudeAccount("local", [fiveHour(10), weekly(60)], { hosts: [{ id: "beelink", name: "beelink" }] });
    const sharedClaude = claudeAccount("shared", [fiveHour(10), weekly(20)], {
      hosts: [],
      sources: [{ pluginId: "claude-accounts", label: "Claude Accounts", resourceId: "shared-b", scope: { kind: "shared" } }],
    });
    const localCodex = codexAccount(50, { hosts: [{ id: "beelink", name: "beelink" }] });
    const choice = decide(reading([localClaude, sharedClaude], [localCodex]), { hostId: "beelink" });
    expect(choice?.model).toBe(OPUS.model);
    expect(choice?.reason).toContain("weekly pace 0.80× vs Codex 1.00×");
  });

  it("does not count an account that is signed out on the target machine", () => {
    const sharedSource = [{ pluginId: "claude-accounts", label: "Claude Accounts", resourceId: "shared", scope: { kind: "shared" as const } }];
    const shared = { hosts: [], sources: sharedSource };
    const a = claudeAccount("a", [fiveHour(10), weekly(97, 5.04)], shared);
    const c = claudeAccount("c", [fiveHour(10), weekly(92, 39.1)], shared);
    const b = claudeAccount("b", [fiveHour(10), weekly(11, 75.6)], { ...shared, signedOutHosts: [{ id: "beelink", name: "beelink", status: "unauthenticated" }] });
    const there = decide(reading([a, b, c]), { hostId: "beelink" });
    expect(there?.reason).toContain("all skipped (Claude: weekly 95% used");
    expect(there?.reasoningLevel).toBe("low");
    const elsewhere = decide(reading([a, b, c]), { hostId: "mac" });
    expect(elsewhere?.reason).not.toContain("Claude: weekly");
    expect(elsewhere?.reasoningLevel).toBe("xhigh");
  });

  it("does not borrow another machine's Codex reading when the target host has none", () => {
    const localClaude = claudeAccount("local", [fiveHour(10), weekly(50)], { hosts: [{ id: "beegent", name: "beegent" }] });
    const remoteCodex = codexAccount(0, { hosts: [{ id: "mac", name: "mac" }] });
    const choice = decide(reading([localClaude], [remoteCodex]), { hostId: "beegent" });
    expect(choice?.model).toBe(OPUS.model);
    expect(choice?.reason).toContain("Codex skipped (its usage is unknown)");
  });

  it("weights Claude accounts by plan weight, as the pool does", () => {
    const big = claudeAccount("big", [weekly(25)], { weight: 10 });
    const small = claudeAccount("small", [weekly(100)], { weight: 1 });
    const choice = decide(reading([big, small], [codexAccount(40)]));
    expect(choice?.model).toBe(OPUS.model);
    expect(choice?.reason).toContain("weekly pace 0.64× vs Codex 0.80×");
  });
});

describe("Google Antigravity", () => {
  it("is never chosen or mentioned, even idle and available while Claude and Codex are both busy", () => {
    const machine = new Map([[CODEX_ASTRA.providerId, runnable], ["acp-antigravity", runnable]]);
    const idle = [idleAntigravityAccount()];
    const busy = decide(reading(claudeAt(1.5), [codexAccount(70)], idle), { machine });
    expect(busy).toMatchObject({ providerId: CODEX_ASTRA.providerId, model: CODEX_ASTRA.model, reasoningLevel: "low" });
    expect(busy?.reason).toBe("Astra: weekly pace 1.40× vs Claude 1.50×; effort low, budget pressure 1.82×");
    const spent = decide(reading([claudeAccount("a", [weekly(95)])], [codexAccount(95)], idle), { machine });
    expect(spent).toMatchObject({ providerId: OPUS.providerId, model: OPUS.model, reasoningLevel: "low" });
    expect(spent?.reason).toBe("Opus: all skipped (Claude: weekly 95% used; Codex: weekly 95% used); effort low, budget pressure 10.00×");
  });
});

describe("skipping a subscription", () => {
  it("skips Claude at 90% weekly, and not at 89%", () => {
    const busy = [codexAccount(60)];
    expect(decide(reading([claudeAccount("a", [weekly(90)])], busy))?.reason).toContain("Claude skipped (weekly 90% used)");
    expect(decide(reading([claudeAccount("a", [weekly(90)])], busy))?.model).toBe(CODEX_ASTRA.model);
    const below = decide(reading([claudeAccount("a", [weekly(89, 1)])], busy));
    expect(below?.model).toBe(OPUS.model);
    expect(below?.reason).not.toContain("Claude skipped");
  });

  it("keeps Claude until 100% weekly while a saved reset can clear it", () => {
    const busy = [codexAccount(60)];
    const saved = (used: number) => claudeAccount("a", [{ ...weekly(used, 30), savedResetExpiresAt: at(10) }]);
    const at95 = decide(reading([saved(95)], busy));
    expect(at95?.model).toBe(OPUS.model);
    expect(at95?.reason).toMatch(/; Claude paced to use a saved reset by (\w{3} )?\d\d:\d\d$/u);
    expect(decide(reading([saved(100)], busy))?.reason).toContain("Claude skipped (weekly 100% used)");
  });

  it("paces Claude to the saved reset's expiry, raising effort to use it", () => {
    expect(decide(reading([claudeAccount("a", [weekly(70, 60)])]))?.reasoningLevel).toBe("medium");
    expect(decide(reading([claudeAccount("a", [{ ...weekly(70, 60), savedResetExpiresAt: at(12) }])]))?.reasoningLevel).toBe("max");
  });

  it("skips Claude only when every account's 5h window is at 85% or more", () => {
    const busy = [codexAccount(60)];
    const both = [claudeAccount("a", [fiveHour(85), weekly(50)]), claudeAccount("b", [fiveHour(99), weekly(50)])];
    const choice = decide(reading(both, busy));
    expect(choice?.model).toBe(CODEX_ASTRA.model);
    expect(choice?.reason).toContain("5h window at 85% or more on every account");
    const one = [claudeAccount("a", [fiveHour(85), weekly(50)]), claudeAccount("b", [fiveHour(84), weekly(50)])];
    expect(decide(reading(one, busy))?.model).toBe(OPUS.model);
    const noFiveHour = [claudeAccount("a", [fiveHour(99), weekly(50)]), claudeAccount("b", [weekly(50)])];
    expect(decide(reading(noFiveHour, busy))?.model).toBe(OPUS.model);
  });

  it("skips Claude when every account is out of weekly quota", () => {
    const spent = [claudeAccount("a", [weekly(100)]), claudeAccount("b", [weekly(100)])];
    expect(decide(reading(spent, [codexAccount(60)]))?.model).toBe(CODEX_ASTRA.model);
  });

  it("skips Codex at 85% on its 5h window, not at 84%", () => {
    const withFiveHour = (used: number) => [codexAccount(10, { windows: [fiveHour(used), weekly(10)] })];
    const skipped = decide(reading(claudeAt(1.0), withFiveHour(85)));
    expect(skipped?.model).toBe(OPUS.model);
    expect(skipped?.reason).toContain("Codex skipped (5h window at 85% or more on every account)");
    expect(decide(reading(claudeAt(1.0), withFiveHour(84)))?.model).toBe(CODEX_ASTRA.model);
  });

  it("goes to Opus when both are skipped", () => {
    const choice = decide(reading([claudeAccount("a", [weekly(95)])], [codexAccount(95)]));
    expect(choice?.model).toBe(OPUS.model);
    expect(choice?.reason).toContain("all skipped (Claude: weekly 95% used; Codex: weekly 95% used)");
  });
});

describe("early in a window", () => {
  it("does not borrow an exhausted Claude account's low effort while Codex is warming up", () => {
    const fresh = { ...weekly(2, 167.75), announcedResetAt: at(25) };
    const input = reading(claudeAt(2), [codexAccount(2, { windows: [fresh] })]);
    expect(decide(input)).toMatchObject({ model: CODEX_ASTRA.model, reasoningLevel: "medium" });
    expect(runningEfforts({ usage: input, bands, hostId: null, now: NOW }).find(row => row.subscription === "Codex")?.pace).toBeNull();
  });

  it("uses the last 10% only during a live Codex announcement and still respects short limits", () => {
    const week = { ...weekly(95), announcedResetAt: at(2) };
    const choose = (...windows: UsageWindow[]) => decide(reading(claudeAt(2), [codexAccount(95, { windows })]));
    expect(choose(week)?.model).toBe(CODEX_ASTRA.model);
    expect(choose(week, fiveHour(85))?.model).toBe(OPUS.model);
    expect(choose({ ...week, usedPercent: 100 })?.model).toBe(OPUS.model);
    expect(choose({ ...week, announcedResetAt: at(-1) })?.model).toBe(OPUS.model);
  });

  it("uses used ÷ elapsed with elapsed floored at 5% when the ratio is null", () => {
    const early = codexAccount(2, { windows: [weekly(2, 167.9)] });
    const choice = decide(reading(claudeAt(1.0), [early]));
    expect(choice?.model).toBe(CODEX_ASTRA.model);
    expect(choice?.reason).toContain("weekly pace 0.40× vs Claude 1.00×");
  });

  it("reads a Codex account at 0% as pace 0", () => {
    const choice = decide(reading(claudeAt(1.0), [codexAccount(0, { windows: [weekly(0, 167.99)] })]));
    expect(choice?.reason).toContain("weekly pace 0.00× vs Claude 1.00×");
  });

  it("applies the same floor to an early Claude window", () => {
    const claude = [claudeAccount("a", [weekly(2, 167.9)])];
    const choice = decide(reading(claude, [codexAccount(30)]));
    expect(choice?.model).toBe(OPUS.model);
    expect(choice?.reason).toContain("weekly pace 0.40× vs Codex 0.60×");
  });

  it("does not put threads at max effort right after a usage reset", () => {
    const freshClaude = [claudeAccount("a", [fiveHour(0), weekly(0, 167.9)])];
    const freshCodex = [codexAccount(0, { windows: [weekly(0, 167.9)] })];
    const bothFresh = decide(reading(freshClaude, freshCodex));
    expect(bothFresh?.reasoningLevel).toBe("high");
    expect(bothFresh?.reason).toContain("budget pressure 1.00×");

    const claudeOnlyFresh = decide(reading(freshClaude));
    expect(claudeOnlyFresh?.reasoningLevel).toBe("high");
    expect(claudeOnlyFresh?.reason).toContain("budget pressure 1.00×");

    const mixed = decide(reading([claudeAccount("fresh", [fiveHour(0), weekly(0, 167.9)]), claudeAccount("mid", [fiveHour(10), weekly(55)])]));
    expect(mixed?.reasoningLevel).toBe("medium");
    expect(mixed?.reason).toContain("budget pressure 1.03×");
  });

  it.each([
    [0, 167.9, "high"],
    [1, 167.9, "medium"],
    [4, 167, "medium"],
    [4.9, 160, "medium"],
    [0, 160, "high"],
  ])("moves a running thread off last week's max (used %s, hours left %s, effort %s)", (used, left, level) => {
    const usage = reading([codexAccount(used, { windows: [weekly(used, left)] })]);
    const turn = chooseTurnEffort({ usage, bands, hostId: null, now: NOW, providerId: "pi", model: CODEX_ASTRA.model, reasoningLevel: "max" });
    expect(turn?.reasoningLevel).toBe(level);
  });
});

describe("effort from remaining budget", () => {
  it("uses Medium for 95% quota left with 97.5% of an announced window remaining", () => {
    const week = { ...weekly(5, 167.375), announcedResetAt: at(24.375) };
    const usage = reading(claudeAt(2), [codexAccount(5, { windows: [week] })]);
    const choice = decide(usage);
    expect(choice?.reasoningLevel).toBe("medium");
    expect(choice?.reason).toContain("weekly pace 2.00×");
    const input = { usage, bands, hostId: null, now: NOW };
    expect(runningEfforts(input)[1]).toMatchObject({ pace: 2, budgetPressure: expect.closeTo(97.5 / 95, 6), reasoningLevel: "medium" });
    expect(chooseTurnEffort({ ...input, providerId: "pi", model: CODEX_ASTRA.model, reasoningLevel: "low" })?.reasoningLevel).toBe("medium");
  });

  it("distinguishes early and late spending at the same historical rate", () => {
    const choose = (used: number, left: number) => decide(reading([claudeAccount("a", [weekly(used, left)])]));
    expect(choose(10, 154)?.reasoningLevel).toBe("medium");
    expect(choose(80, 56)?.reasoningLevel).toBe("low");
  });

  it("reports exhaustion without dividing by zero or treating the budget as unknown", () => {
    const usage = reading(claudeAt(2));
    expect(decide(usage)?.reason).toContain("effort low, budget exhausted");
    const row = runningEfforts({ usage, bands, hostId: null, now: NOW })[0];
    expect(row).toMatchObject({ budgetPressure: "exhausted", reasoningLevel: "low" });
    expect(effortForPressure(parseEffortBands("1=high,medium").bands, "exhausted")).toBe("medium");
  });

  it.each([
    [0.5, "max"],
    [0.8, "xhigh"],
    [0.95, "high"],
    [1.1, "medium"],
    [1.7, "low"],
  ])("gives Opus effort %s× time left vs quota left: %s", (pressure, level) => {
    const choice = decide(reading([claudeAccount("a", [weekly(50, 84 * pressure)])]));
    expect(choice?.model).toBe(OPUS.model);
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
    expect(effortForPressure(bands, overall)).toBe(level);
  });

  it("weighs the two budgets by plan for effort and falls back to Claude alone", () => {
    const both = decide(reading(claudeAt(0.8), [codexAccount(60, codexPlus)]));
    expect(both?.model).toBe(OPUS.model);
    expect(both?.reasoningLevel).toBe("xhigh");
    expect(both?.reason).toContain("budget pressure 0.86×");
    const alone = decide(reading(claudeAt(0.8)));
    expect(alone?.reasoningLevel).toBe("xhigh");
    expect(alone?.reason).toContain("budget pressure 0.83×");
  });

  it("pools time and quota per account instead of averaging provider buckets", () => {
    const claudeSubs = [
      claudeAccount("a", [fiveHour(10), weekly(30)]),
      claudeAccount("b", [fiveHour(10), weekly(30)]),
      claudeAccount("c", [fiveHour(10), weekly(30)]),
    ];
    const choice = decide(reading(claudeSubs, [codexAccount(70, codexPlus)]));
    expect(choice?.model).toBe(OPUS.model);
    expect(choice?.reasoningLevel).toBe("xhigh");
    expect(choice?.reason).toContain("budget pressure 0.73×");
  });

  it("counts each Claude subscription by its plan, so a Max 20x weighs ten Codex Plus plans", () => {
    const claudeSubs = [
      claudeAccount("a", [fiveHour(10), weekly(50)]),
      claudeAccount("b", [fiveHour(10), weekly(15)]),
      claudeAccount("c", [fiveHour(10), weekly(60)]),
    ];
    const earlyCodex = codexAccount(25, { ...codexPlus, windows: [weekly(25, 160)] });
    const choice = decide(reading(claudeSubs, [earlyCodex]));
    expect(choice?.model).toBe(OPUS.model);
    expect(choice?.reasoningLevel).toBe("xhigh");
    expect(choice?.reason).toContain("Codex 5.25×");
    expect(choice?.reason).toContain("budget pressure 0.87×");
    const pro = decide(reading([claudeAccount("p", [fiveHour(10), weekly(20)], { weight: 1 })], [codexAccount(80, codexPlus)]));
    expect(pro?.reason).toContain("budget pressure 1.00×");
  });

  it("leaves a skipped subscription out of the pooled budget", () => {
    const withoutCodex = decide(reading(claudeAt(0.8), [codexAccount(60)]), { machine: machineWith({ runnable: false, reason: "Pi is not available on this machine", settled: true }) });
    expect(withoutCodex?.model).toBe(OPUS.model);
    expect(withoutCodex?.reasoningLevel).toBe("xhigh");
    expect(withoutCodex?.reason).toContain("budget pressure 0.83×");
    const gated = decide(reading(claudeAt(0.8), [codexAccount(60, { windows: [fiveHour(90), weekly(60)] })]));
    expect(gated?.reasoningLevel).toBe("xhigh");
    const claudeGated = decide(reading([claudeAccount("a", [fiveHour(10), weekly(95)])], [codexAccount(30)]));
    expect(claudeGated?.model).toBe(CODEX_ASTRA.model);
    expect(claudeGated?.reasoningLevel).toBe("xhigh");
    expect(claudeGated?.reason).toContain("budget pressure 0.71×");
  });

  it("uses both known budgets when both subscriptions are skipped", () => {
    const choice = decide(reading([claudeAccount("a", [fiveHour(10), weekly(95)])], [codexAccount(60)]), { machine: machineWith({ runnable: false, reason: "no Codex", settled: true }) });
    expect(choice?.model).toBe(OPUS.model);
    expect(choice?.reasoningLevel).toBe("low");
  });

  it("uses Codex alone when Claude is unknown", () => {
    const choice = decide(reading(claudeAt(1.0, { stale: true }), [codexAccount(50)]));
    expect(choice?.reasoningLevel).toBe("medium");
  });

  it("uses high when no pace is known", () => {
    expect(decide(reading([]))?.reasoningLevel).toBe("high");
  });

  it("follows the configured bands", () => {
    const custom = parseEffortBands("1.5=low,high").bands;
    expect(effortForPressure(custom, 1.4)).toBe("low");
    expect(effortForPressure(custom, 1.5)).toBe("high");
    expect(decide(reading(claudeAt(1.0)), { settings: { enabled: true, bands: custom } })?.reasoningLevel).toBe("low");
  });

  it("clamps to the nearest lower level a model has", () => {
    expect(clampEffort({ ...OPUS, efforts: ["low", "medium", "high", "xhigh"] }, "max")).toBe("xhigh");
    expect(clampEffort(OPUS, "max")).toBe("max");
    expect(clampEffort({ ...OPUS, efforts: ["low", "high"] }, "medium")).toBe("low");
    expect(clampEffort({ ...OPUS, efforts: ["medium", "high"] }, "low")).toBe("medium");
  });
});

describe("Astra on Pi", () => {
  it("gets the thread when its weekly pace is the lower one", () => {
    const choice = decide(reading(claudeAt(1.0), [codexAccount(20)]));
    expect(choice).toMatchObject({ providerId: "pi", model: "openai-codex/gpt-6.3-astra" });
    expect(choice?.reason).toMatch(/^Astra: weekly pace 0\.40× vs Claude 1\.00×;/u);
  });

  it("is skipped where Pi cannot start, and Opus gets the thread", () => {
    const blocked = { runnable: false, reason: "Pi is not available on this machine", settled: true } as const;
    const choice = decide(reading(claudeAt(1.0), [codexAccount(10)]), { machine: machineWith(blocked) });
    expect(choice?.model).toBe(OPUS.model);
    expect(choice?.reason).toContain("Codex skipped (Pi is not available on this machine)");
  });

  it("is skipped on a machine with no Codex subscription of its own, such as one signed in with an API key", () => {
    const subscription = codexAccount(10, { hosts: [{ id: "beegent", name: "beegent" }] });
    const apiKey = codexAccount(0, { hosts: [{ id: "minith", name: "minith" }], status: "error", windows: [], accountKey: null, observedAt: null, stale: true });
    const sharedClaude = (host: string) => claudeAt(1.0, { hosts: [{ id: host, name: host }] });
    const onMinith = decide(reading(sharedClaude("minith"), [subscription, apiKey]), { hostId: "minith" });
    expect(onMinith?.model).toBe(OPUS.model);
    expect(onMinith?.reason).toContain("Codex skipped (its usage is unknown)");
    expect(decide(reading(sharedClaude("beegent"), [subscription, apiKey]), { hostId: "beegent" })?.model).toBe(CODEX_ASTRA.model);
  });

  it("is skipped at 90% weekly, not at 89%", () => {
    const early = (used: number) => codexAccount(used, { windows: [weekly(used, 6)] });
    expect(decide(reading(claudeAt(1.7), [early(90)]))?.reason).toContain("Codex skipped (weekly 90% used)");
    expect(decide(reading(claudeAt(1.7), [early(89)]))?.model).toBe(CODEX_ASTRA.model);
  });

  it("offers max effort, and counts its budget by plan weight for effort", () => {
    const choice = decide(reading(claudeAt(0.6), [codexAccount(20)]));
    expect(choice).toMatchObject({ providerId: CODEX_ASTRA.providerId, model: CODEX_ASTRA.model, reasoningLevel: "max" });
    expect(choice?.reason).toContain("effort max, budget pressure 0.67×");
    const busier = decide(reading(claudeAt(1.4), [codexAccount(45)]));
    expect(busier).toMatchObject({ providerId: CODEX_ASTRA.providerId, model: CODEX_ASTRA.model, reasoningLevel: "medium" });
    expect(busier?.reason).toContain("budget pressure 1.18×");
  });

  it("never starts a thread at ultra or persistent, which bb cannot delegate for", () => {
    for (const level of ["ultra", "persistent"]) {
      const choice = decide(reading(claudeAt(1.0), [codexAccount(20)]), { request: { origin: "cli", parentThreadId: null, requested: { providerId: null, model: null, reasoningLevel: level }, sources: { providerId: null, model: null, reasoningLevel: "explicit" } } });
      expect(choice?.model).toBe(CODEX_ASTRA.model);
      expect(choice?.reasoningLevel).toBe("xhigh");
      expect(choice?.reason).toContain("effort xhigh, budget pressure 0.77×");
    }
  });
});

describe("effort on a running thread", () => {
  const claudeThread = { providerId: "pi", model: "claude-bridge/claude-opus-5-6" };
  const codexThread = { providerId: "codex", model: "gpt-6.3-astra" };
  const turn = (usage: UsageReading | null, thread: { providerId: string; model: string }, reasoningLevel = "high", hostId: string | null = null) =>
    chooseTurnEffort({ usage, bands, hostId, now: NOW, reasoningLevel, ...thread });
  const apart = reading(claudeAt(0.03), [codexAccount(66.5)], [idleAntigravityAccount()]);

  it.each([
    ["Claude", claudeThread, "max"],
    ["Codex", codexThread, "low"],
    ["Astra on Pi", { providerId: "pi", model: "openai-codex/gpt-6.3-astra" }, "low"],
  ])("follows %s's own budget, not the overall one", (_name, thread, level) => {
    expect(turn(apart, thread)?.reasoningLevel).toBe(level);
  });

  it("says which budget set the effort", () => {
    expect(turn(apart, codexThread)).toEqual({ reasoningLevel: "low", reason: "Codex budget pressure 1.49×: effort low" });
  });

  it("covers an older model of the same subscription", () => {
    expect(turn(apart, { providerId: "pi", model: "claude-bridge/claude-opus-5-5" })?.reasoningLevel).toBe("max");
    expect(turn(apart, { providerId: "codex", model: "gpt-6-astra" })?.reasoningLevel).toBe("low");
  });

  it("reads the accounts of the thread's machine", () => {
    const here = claudeAccount("here", [weekly(1.5)], { hosts: [{ id: "here", name: "Here" }] });
    const there = claudeAccount("there", [weekly(70)], { hosts: [{ id: "there", name: "There" }] });
    expect(turn(reading([here, there]), claudeThread, "high", "here")?.reasoningLevel).toBe("max");
    expect(turn(reading([here, there]), claudeThread, "high", "there")?.reasoningLevel).toBe("low");
  });

  it.each([
    ["pi on another vendor's model", { providerId: "pi", model: "kourier/deepseek-v4.1-flash" }],
    ["Claude Code", { providerId: "claude-code", model: "claude-opus-5-6" }],
    ["Antigravity, though its account is idle", { providerId: "acp-antigravity", model: "gemini-4-neon" }],
    ["another agent", { providerId: "acp-grok", model: "grok-5" }],
  ])("leaves %s alone", (_name, thread) => {
    expect(turn(apart, thread)).toBeNull();
  });

  it("answers nothing when the thread is already at that effort", () => {
    expect(turn(apart, claudeThread, "max")).toBeNull();
    expect(turn(apart, claudeThread, "xhigh")?.reasoningLevel).toBe("max");
  });

  it.each([
    ["no reading", null],
    ["no account", reading([])],
    ["a stale reading", reading(claudeAt(0.03, { stale: true }))],
    ["a reading from before the reset", reading([claudeAccount("a", [weekly(2, -1)])])],
  ])("keeps the effort with %s", (_name, usage) => {
    expect(turn(usage, claudeThread)).toBeNull();
    expect(runningEfforts({ usage, bands, hostId: null, now: NOW })[0]).toEqual({ subscription: "Claude", pace: null, budgetPressure: null, reasoningLevel: null });
  });

  it("counts a just-reset account's budget but not its pace", () => {
    const usage = reading([claudeAccount("fresh", [weekly(0, 167.9)]), claudeAccount("mid", [weekly(55)])]);
    expect(turn(usage, claudeThread)).toMatchObject({ reasoningLevel: "medium", reason: "Claude budget pressure 1.03×: effort medium" });
    expect(runningEfforts({ usage, bands, hostId: null, now: NOW })[0]?.pace).toBeCloseTo(1.1, 6);
  });

  it("follows the budget of a subscription too spent for new threads", () => {
    const spent = reading([claudeAccount("a", [fiveHour(99), weekly(95)])]);
    expect(turn(spent, claudeThread)?.reasoningLevel).toBe("low");
  });

  it("lists what each subscription's threads get", () => {
    expect(runningEfforts({ usage: reading(claudeAt(0.5), [codexAccount(45)]), bands, hostId: null, now: NOW })).toEqual([
      { subscription: "Claude", pace: 0.5, budgetPressure: 50 / 75, reasoningLevel: "max" },
      { subscription: "Codex", pace: 0.9, budgetPressure: 50 / 55, reasoningLevel: "high" },
    ]);
  });
});

describe("effort on a subagent", () => {
  const spawn = (overrides: { model?: string | null; providerId?: string; parentThreadId?: string | null; reasoningLevel?: string | null; origin?: string } = {}) => ({
    origin: overrides.origin ?? "cli", parentThreadId: overrides.parentThreadId === undefined ? "thr_parent" : overrides.parentThreadId,
    requested: { providerId: overrides.providerId ?? "pi", model: overrides.model === undefined ? CODEX_ASTRA.model : overrides.model, reasoningLevel: overrides.reasoningLevel ?? null },
    sources: { providerId: "explicit", model: "explicit", reasoningLevel: null },
  });
  const start = (usage: UsageReading | null, request = spawn(), enabled = true) =>
    chooseSubagentEffort({ usage, bands, hostId: null, now: NOW, settings: { enabled, bands }, request });
  const apart = reading(claudeAt(0.03), [codexAccount(66.5)]);

  it("keeps the named model and follows that model's own budget", () => {
    expect(start(apart)).toEqual({ providerId: "pi", model: CODEX_ASTRA.model, reasoningLevel: "low", reason: `Subagent keeps ${CODEX_ASTRA.model}; effort low, Codex budget pressure 1.49×` });
    expect(start(apart, spawn({ model: "claude-bridge/claude-sonnet-5-6" }))).toMatchObject({ model: "claude-bridge/claude-sonnet-5-6", reasoningLevel: "xhigh" });
  });

  it("starts at high when the budget is unknown", () => {
    expect(start(null)?.reasoningLevel).toBe("high");
  });

  it.each([
    ["a named effort", spawn({ reasoningLevel: "xhigh" })],
    ["a thread with no parent", spawn({ parentThreadId: null })],
    ["a model of another subscription", spawn({ model: "kourier/deepseek-v4.1-flash" })],
    ["a spawn without a model", spawn({ model: null })],
    ["a native Codex thread", spawn({ providerId: "codex", model: "gpt-5.6-sol" })],
    ["a native Claude Code thread", spawn({ providerId: "claude-code", model: "claude-opus-5-6" })],
    ["a composer thread", spawn({ origin: "app" })],
  ])("leaves %s alone", (_name, request) => {
    expect(start(apart, request)).toBeNull();
  });

  it("leaves everything alone while autopilot is off", () => {
    expect(start(apart, spawn(), false)).toBeNull();
  });

  it("stops at xhigh for a subagent on every path, but not for a top-level thread", () => {
    const idle = reading(claudeAt(0.03));
    const unnamed = { origin: "cli", requested: { providerId: null, model: null, reasoningLevel: null }, sources: { providerId: null, model: null, reasoningLevel: null } };
    expect(decide(idle, { request: { ...unnamed, parentThreadId: "thr_parent" } })?.reasoningLevel).toBe("xhigh");
    expect(decide(idle, { request: { ...unnamed, parentThreadId: null } })?.reasoningLevel).toBe("max");
    const turn = { usage: idle, bands, hostId: null, now: NOW, providerId: "pi", model: OPUS.model };
    expect(chooseTurnEffort({ ...turn, reasoningLevel: "max", subagent: true })?.reasoningLevel).toBe("xhigh");
    expect(chooseTurnEffort({ ...turn, reasoningLevel: "xhigh", subagent: true })).toBeNull();
    expect(chooseTurnEffort({ ...turn, reasoningLevel: "xhigh" })?.reasoningLevel).toBe("max");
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
    origin, parentThreadId: null, requested: { providerId, model, reasoningLevel: null },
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
    const named = (reasoningLevel: string, origin = "cli") => ({ origin, parentThreadId: null, requested: { providerId: null, model: null, reasoningLevel }, sources: { providerId: null, model: null, reasoningLevel: "explicit" } });
    const opus = decide(reading(claudeAt(0.4), [codexAccount(40)]), { request: named("low") });
    expect(opus).toMatchObject({ providerId: OPUS.providerId, model: OPUS.model, reasoningLevel: "low" });
    expect(opus?.reason).toContain("effort low as requested");
    const codex = decide(reading(claudeAt(1.0), [codexAccount(10)]), { request: named("max") });
    expect(codex).toMatchObject({ providerId: CODEX_ASTRA.providerId, model: CODEX_ASTRA.model, reasoningLevel: "max" });
    expect(codex?.reason).toContain("effort max as requested");
    expect(decide(reading(claudeAt(1.0)), { request: named("bogus") })?.reasoningLevel).toBe("medium");
    expect(decide(reading(claudeAt(1.0)), { request: named("low", "app") })?.reasoningLevel).toBe("medium");
  });

  it("chooses nothing when autopilot is off", () => {
    expect(decide(reading(claudeAt(1.0)), { settings: { enabled: false, bands }, request: request("app", null, null) })).toBeNull();
  });
});

describe("runnability", () => {
  const listed = { modelLoadError: null, models: [{ model: "gpt-6-astra" }, { model: CODEX_ASTRA.model }] };
  const available = new Map([[CODEX_ASTRA.providerId, true]]);

  it("is runnable when the provider is available and lists the model", () => {
    expect(runnability(CODEX_ASTRA, available, listed, "Mac")).toEqual({ runnable: true });
  });

  it.each([
    ["providers unreadable", null, listed, "could not check Pi on Mac", false],
    ["provider missing", new Map(), listed, "Pi is not available on Mac", true],
    ["provider disabled", new Map([[CODEX_ASTRA.providerId, false]]), listed, "Pi is not available on Mac", true],
    ["catalog unreadable", available, null, "could not list Pi's models on Mac", false],
    ["model load error", available, { modelLoadError: { code: "missing_executable" }, models: [] }, "Pi cannot start on Mac (missing_executable)", false],
    ["model load error with detail", available, { modelLoadError: { code: "failed", detail: "Host is not connected" }, models: [] }, "Pi cannot start on Mac (failed: Host is not connected)", false],
    ["model not listed", available, { modelLoadError: null, models: [{ model: "gpt-6-astra" }] }, "Pi does not list openai-codex/gpt-6.3-astra on Mac", true],
  ] as const)("is not runnable when %s", (_name, providers, catalog, reason, settled) => {
    expect(runnability(CODEX_ASTRA, providers, catalog, "Mac")).toEqual({ runnable: false, reason, settled });
  });
});
