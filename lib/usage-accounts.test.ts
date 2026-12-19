import { describe, expect, it } from "vitest";
import { accountId, currentClaudePlan, currentCodexPlan, isWeeklyWindow, mergeAccounts, parsePairs, signedOutLabel, usableOnHost, withAccountSettings } from "./usage-accounts";
import { makeAccount, NOW } from "../tests/usage-fixtures";
import { paceForWindows } from "./pace";
import type { UsageAccount } from "./usage-accounts";

describe("quota account identities", () => {
  it("merges the same issued identity across two sources and machines using the freshest measurement", () => {
    const host = makeAccount();
    const otherHost = makeAccount({ hosts: [{ id: "mac", name: "MacBook" }], sources: [{ ...host.sources[0]!, resourceId: "mac-a" }], observedAt: NOW - 1000 });
    const shared = makeAccount({ hostId: "", hosts: [], observedAt: NOW + 1000, accountEmail: "renamed@example.test", plan: { id: "pro", multiplier: null },
      windows: [{ ...host.windows[1]!, usedPercent: 71 }], sources: [{ pluginId: "claude-accounts", label: "Claude Accounts", resourceId: "a", scope: { kind: "shared" } }] });
    const [account] = mergeAccounts([host, shared, otherHost]);
    expect(account).toMatchObject({ accountKey: host.accountKey, windows: shared.windows, observedAt: shared.observedAt, plan: shared.plan, accountEmail: shared.accountEmail });
    expect(account?.hosts.map(host => host.name)).toEqual(["Beelink", "MacBook"]);
    expect(account?.sources).toHaveLength(3);
  });
  it("keeps the freshest plan that has a known size when a newer source names an unsized plan, regardless of row order", () => {
    const sized = makeAccount({ observedAt: NOW - 90_000, plan: { id: "max", multiplier: 5 }, planLabel: "Max (5x)",
      sources: [{ pluginId: "claude-accounts", label: "Claude Accounts", resourceId: "a", scope: { kind: "shared" } }] });
    const newerSized = makeAccount({ observedAt: NOW - 60_000, plan: { id: "max", multiplier: 20 }, planLabel: "Max (20x)",
      sources: [{ pluginId: "account-pool", label: "Account Pooler", resourceId: "a", scope: { kind: "shared" } }] });
    const unsized = makeAccount({ observedAt: NOW, plan: { id: "ultra", multiplier: null }, planLabel: "Ultra",
      windows: [{ ...sized.windows[1]!, usedPercent: 64 }] });
    for (const rows of [[sized, newerSized, unsized], [unsized, newerSized, sized], [newerSized, unsized, sized], [unsized, sized, newerSized]]) {
      const [account] = mergeAccounts(rows);
      expect(account).toMatchObject({ observedAt: NOW, windows: unsized.windows, plan: { id: "max", multiplier: 20 }, planLabel: "Max (20x)" });
      expect(withAccountSettings(account!, new Map(), new Map()).weight).toBe(20);
    }
  });
  it("keeps the freshest unsized plan when no source knows the size", () => {
    const older = makeAccount({ observedAt: NOW - 90_000, plan: { id: "team", multiplier: null }, planLabel: "Team" });
    const newer = makeAccount({ observedAt: NOW, plan: { id: "ultra", multiplier: null }, planLabel: "Ultra" });
    for (const rows of [[older, newer], [newer, older]]) expect(mergeAccounts(rows)[0]).toMatchObject({ plan: newer.plan, planLabel: "Ultra" });
  });
  it("never merges null identities or two issued identities with the same email", () => {
    expect(mergeAccounts([makeAccount({ accountKey: null }), makeAccount({ accountKey: null }), makeAccount(), makeAccount({ accountKey: "anthropic:account:b" })])).toHaveLength(4);
    expect(accountId(makeAccount())).not.toBe(accountId(makeAccount({ accountKey: "anthropic:account:b" })));
  });
  it.each(["stale", "failed"])("keeps an older healthy duplicate authoritative when another source is %s, regardless of row order", state => {
    const healthy = makeAccount({ observedAt: NOW - 90_000 });
    const unusable = makeAccount({
      status: state === "failed" ? "error" : "ok", stale: state === "stale", observedAt: NOW - 30_000,
      accountEmail: null, plan: null, planLabel: null, message: "source offline", windows: [],
    });
    for (const rows of [[unusable, healthy], [healthy, unusable]]) {
      expect(mergeAccounts(rows)[0]).toMatchObject({
        status: "ok", stale: false, observedAt: NOW - 90_000, message: "source offline",
        accountEmail: "a@example.test", plan: { id: "max", multiplier: 20 }, planLabel: "Max 20x", windows: healthy.windows,
      });
    }
  });
  it("uses the newest last-success timestamp when every source is stale, regardless of row order", () => {
    const older = makeAccount({ stale: true, observedAt: NOW - 90_000 });
    const newer = makeAccount({ stale: true, status: "error", observedAt: NOW - 30_000,
      windows: [{ ...older.windows[1]!, usedPercent: 71 }], message: "source offline" });
    for (const rows of [[older, newer], [newer, older]]) {
      expect(mergeAccounts(rows)[0]).toMatchObject({
        stale: true, status: "error", observedAt: NOW - 30_000, windows: newer.windows, message: "source offline",
      });
    }
  });
});

it("uses explicit window kinds before label heuristics, including unlabelled model families", () => {
  expect(isWeeklyWindow({ label: "Fable", kind: "weekly" })).toBe(true);
  expect(isWeeklyWindow({ label: "Weekly", kind: "daily" })).toBe(false);
  expect(isWeeklyWindow({ label: "7-day limit" })).toBe(true);
  const windows = makeAccount().windows.map(window => ({ ...window, label: "Opaque label" }));
  expect(paceForWindows(windows, NOW).map(pace => pace?.windowMs)).toEqual([5 * 3_600_000, 168 * 3_600_000, 168 * 3_600_000]);
});

it("uses aliases and positive weight overrides without using display labels as identity", () => {
  const account = makeAccount({ accountEmail: "A@EXAMPLE.TEST" });
  expect(withAccountSettings(account, parsePairs("a@example.test=Work"), parsePairs("a@example.test=5"))).toMatchObject({ accountKey: account.accountKey, accountLabel: "Work", weight: 5 });
  expect(withAccountSettings(account, new Map(), parsePairs("a@example.test=0"))).toMatchObject({ weight: 20, accountLabel: "A" });
  expect(withAccountSettings(makeAccount({ plan: { id: "pro", multiplier: null }, accountEmail: null }), new Map(), new Map())).toMatchObject({ weight: 1 });
  expect(withAccountSettings(makeAccount({ plan: null }), new Map(), new Map())).toMatchObject({ weight: null });
});

it("shows Claude's current plan names and weighs plans by their weekly limit", () => {
  const ultra = { plan: { id: "ultra", multiplier: 10 }, planLabel: "Ultra" };
  expect(currentClaudePlan({ plan: { id: "max", multiplier: 20 }, planLabel: "Max 20x" })).toEqual(ultra);
  expect(currentClaudePlan({ plan: { id: "ultra", multiplier: null }, planLabel: "Ultra" })).toEqual(ultra);
  expect(currentClaudePlan({ plan: { id: "max", multiplier: 5 }, planLabel: "Max (5x)" })).toEqual({ plan: { id: "max", multiplier: 5 }, planLabel: "Max" });
  const unsized = { plan: { id: "max", multiplier: null }, planLabel: "Max" };
  expect(currentClaudePlan(unsized)).toBe(unsized);
  expect(withAccountSettings(makeAccount(currentClaudePlan({ plan: { id: "max", multiplier: 20 }, planLabel: "Max 20x" })), new Map(), new Map()).weight).toBe(10);
});

it("weighs Codex plans by their weekly limit as a multiple of Plus", () => {
  const weightOf = (id: string) => withAccountSettings(makeAccount({ id: "codex", ...currentCodexPlan({ plan: { id, multiplier: null }, planLabel: id }) }), new Map(), new Map()).weight;
  expect(weightOf("plus")).toBe(1);
  expect(weightOf("prolite")).toBe(10);
  expect(weightOf("pro")).toBe(20);
  expect(weightOf("team")).toBeNull();
  const none = { plan: null, planLabel: null };
  expect(currentCodexPlan(none)).toBe(none);
});

it("names each Codex tier by its price, since the API calls the $100 Pro plan prolite", () => {
  const labelOf = (id: string, planLabel: string) => currentCodexPlan({ plan: { id, multiplier: null }, planLabel }).planLabel;
  expect(labelOf("prolite", "Prolite")).toBe("Pro $100");
  expect(labelOf("pro", "Pro")).toBe("Pro $200");
  expect(labelOf("plus", "Plus")).toBe("Plus");
  expect(labelOf("team", "Team")).toBe("Team");
});

describe("machines where an account is signed out", () => {
  const shared = (overrides: Partial<UsageAccount> = {}) => makeAccount({
    hostId: "", hostName: "Claude Accounts", hosts: [], sources: [{ pluginId: "claude-accounts", label: "Claude Accounts", resourceId: "a", scope: { kind: "shared" } }], ...overrides,
  });
  const signedOut = (hostId: string, status: UsageAccount["status"] = "unauthenticated", overrides: Partial<UsageAccount> = {}) => makeAccount({
    hostId, hostName: hostId, hosts: [{ id: hostId, name: hostId }], status, stale: true, observedAt: null, windows: [],
    message: `Claude Accounts: ${status}`, sources: [{ pluginId: "claude-accounts", label: "Claude Accounts", resourceId: `a@${hostId}`, scope: { kind: "host", hostId, hostName: hostId } }], ...overrides,
  });

  it("lists a signed-out machine apart from the machines the account is on, without leaking its message", () => {
    const [account] = mergeAccounts([signedOut("beelink"), shared({ hosts: [{ id: "mac", name: "MacBook" }] })]);
    expect(account).toMatchObject({ status: "ok", message: null, hosts: [{ id: "mac", name: "MacBook" }], signedOutHosts: [{ id: "beelink", name: "beelink", status: "unauthenticated" }] });
    expect(signedOutLabel(account!)).toBe("signed out on beelink");
  });
  it("lets a healthy report from the same machine win over a signed-out row", () => {
    const [account] = mergeAccounts([signedOut("beelink"), shared(), makeAccount()]);
    expect(account?.hosts.map(host => host.id)).toEqual(["beelink"]);
    expect(account?.signedOutHosts).toEqual([]);
    expect(signedOutLabel(account!)).toBeNull();
  });
  it("groups several machines by how they are signed out", () => {
    const [account] = mergeAccounts([signedOut("y"), signedOut("x", "expired"), signedOut("z"), signedOut("z"), shared()]);
    expect(account?.signedOutHosts).toHaveLength(3);
    expect(signedOutLabel(account!)).toBe("signed out on y, z, login expired on x");
  });
  it("keeps a lone signed-out row exactly as reported", () => {
    const lone = signedOut("beelink");
    expect(mergeAccounts([lone])).toEqual([lone]);
    expect(mergeAccounts([lone, signedOut("mac")])[0]).toMatchObject({ status: "unauthenticated", hosts: [{ id: "beelink" }, { id: "mac" }], signedOutHosts: [] });
  });
  it("keeps signed-out machines when an already merged account is merged again", () => {
    const once = mergeAccounts([signedOut("beelink"), shared()]);
    expect(mergeAccounts(once)).toEqual(once);
    expect(mergeAccounts([...once, signedOut("mac")])[0]?.signedOutHosts.map(host => host.id)).toEqual(["beelink", "mac"]);
  });
  it("swaps a machine that is healthy again for one that just signed out", () => {
    const [merged] = mergeAccounts([signedOut("beelink"), shared()]);
    const [account] = mergeAccounts([merged!, makeAccount({ hosts: [{ id: "beelink", name: "beelink" }] }), signedOut("mac")]);
    expect(account?.signedOutHosts.map(host => host.id)).toEqual(["mac"]);
  });
  it("makes an account unusable on the machine it is signed out on, even through a shared source", () => {
    const [account] = mergeAccounts([signedOut("beelink"), shared()]);
    expect(usableOnHost(account!, "beelink")).toBe(false);
    expect(usableOnHost(account!, "mac")).toBe(true);
  });
});
