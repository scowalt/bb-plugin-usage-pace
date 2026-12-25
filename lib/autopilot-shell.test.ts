import { afterEach, describe, expect, it, vi } from "vitest";
import { NOW, at, makeAccount } from "../tests/usage-fixtures";
import { CODEX_ASTRA, OPUS, parseEffortBands, type UsageReading } from "./autopilot";
import { COLD_WAIT_MS, RUNNABILITY_FRESH_MS, RUNNABILITY_RETRY_MS, createAutopilot } from "./autopilot-shell";

afterEach(() => {
  vi.useRealTimers();
});

const claude = makeAccount({
  accountKey: "a", weight: 10, hosts: [{ id: "mac", name: "Mac" }], signedOutHosts: [],
  windows: [{ id: "weekly", kind: "weekly", model: null, label: "Weekly limit", weekly: true, usedPercent: 50, resetsAt: at(84) }],
});
const codex = makeAccount({
  id: "codex", accountKey: "openai:chatgpt:c", weight: 10, hosts: [{ id: "mac", name: "Mac" }], signedOutHosts: [],
  windows: [{ id: "weekly", kind: "weekly", model: null, label: "Weekly limit", weekly: true, usedPercent: 5, resetsAt: at(84) }],
});
const usage: UsageReading = { accounts: [claude, codex], fetchedAt: new Date(NOW).toISOString() };

const noSources = { providerId: null, model: null, reasoningLevel: null };
const appRequest = { origin: "app", hostId: "mac", requested: { providerId: null, model: null, reasoningLevel: null }, sources: noSources };
const listsAstra = { modelLoadError: null, models: [{ model: CODEX_ASTRA.model }] };

function setup(overrides: { models?: () => Promise<unknown>; list?: () => Promise<unknown>; readUsage?: () => Promise<UsageReading | null>; enabled?: boolean } = {}) {
  const clock = { now: NOW };
  const codexModels = vi.fn(overrides.models ?? (async () => listsAstra));
  const bb = {
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    sdk: {
      providers: {
        list: vi.fn(overrides.list ?? (async () => [{ id: CODEX_ASTRA.providerId, available: true }])),
        models: codexModels,
      },
      system: { config: vi.fn(async () => ({ primaryHostId: "server" })) },
    },
  };
  const readUsage = vi.fn(overrides.readUsage ?? (async () => usage));
  const controller = new AbortController();
  const autopilot = createAutopilot({
    bb: bb as never, signal: controller.signal, now: () => clock.now, readUsage,
    settings: () => ({ enabled: overrides.enabled ?? true, bands: parseEffortBands("").bands }),
  });
  return { autopilot, bb, readUsage, clock, codexModels };
}

describe("the autopilot shell", () => {
  it("chooses Codex Astra when it has the lower pace and runs on the machine", async () => {
    const { autopilot, bb } = setup();
    const choice = await autopilot.choose(appRequest);
    expect(choice).toMatchObject({ providerId: CODEX_ASTRA.providerId, model: CODEX_ASTRA.model, reasoningLevel: "max" });
    expect(bb.sdk.providers.models).toHaveBeenCalledWith(expect.objectContaining({ hostId: "mac", providerId: CODEX_ASTRA.providerId }));
  });

  it("reads nothing and chooses nothing when autopilot is off or the request names a model", async () => {
    const off = setup({ enabled: false });
    expect(await off.autopilot.choose(appRequest)).toBeNull();
    expect(off.readUsage).not.toHaveBeenCalled();
    expect(off.bb.sdk.providers.list).not.toHaveBeenCalled();
    const named = setup();
    expect(await named.autopilot.choose({ ...appRequest, origin: "cli", requested: { providerId: "pi", model: null, reasoningLevel: null }, sources: { ...noSources, providerId: "explicit" } })).toBeNull();
    expect(named.bb.sdk.providers.list).not.toHaveBeenCalled();
  });

  it("asks the primary machine when the request has no host", async () => {
    const { autopilot, bb } = setup();
    await autopilot.choose({ ...appRequest, hostId: null });
    expect(bb.sdk.providers.models).toHaveBeenCalledWith(expect.objectContaining({ hostId: "server" }));
  });

  it("falls back to Opus when Codex is missing or does not list the model", async () => {
    const missing = setup({ list: async () => [] });
    expect((await missing.autopilot.choose(appRequest))?.providerId).toBe(OPUS.providerId);
    const unlisted = setup({ models: async () => ({ modelLoadError: null, models: [] }) });
    const choice = await unlisted.autopilot.choose(appRequest);
    expect(choice?.providerId).toBe(OPUS.providerId);
    expect(choice?.reason).toContain("does not list gpt-6.3-astra");
  });

  it("reuses a fresh machine check and refreshes an old one in the background", async () => {
    const { autopilot, clock, codexModels } = setup();
    await autopilot.choose(appRequest);
    await autopilot.choose(appRequest);
    expect(codexModels).toHaveBeenCalledTimes(1);
    clock.now += RUNNABILITY_FRESH_MS + 1;
    codexModels.mockImplementation(async () => ({ modelLoadError: { code: "missing_executable" }, models: [] }));
    expect((await autopilot.choose(appRequest))?.providerId).toBe(CODEX_ASTRA.providerId);
    await vi.waitFor(() => expect(codexModels).toHaveBeenCalledTimes(2));
    await vi.waitFor(async () => expect((await autopilot.choose(appRequest))?.providerId).toBe(OPUS.providerId));
  });

  it("does not recheck soon, or wait, on a machine that simply has no Codex", async () => {
    const { autopilot, bb, clock } = setup({ list: async () => [] });
    expect((await autopilot.choose(appRequest))?.providerId).toBe(OPUS.providerId);
    clock.now += RUNNABILITY_RETRY_MS + 1;
    expect((await autopilot.choose(appRequest))?.providerId).toBe(OPUS.providerId);
    expect(bb.sdk.providers.list).toHaveBeenCalledTimes(1);
  });

  it("checks again soon after Codex Astra could not start, and waits for that check", async () => {
    const hostDown = { modelLoadError: { code: "failed", detail: "Host is not connected" }, models: [] };
    const { autopilot, clock, codexModels } = setup({ models: async () => hostDown });
    const first = await autopilot.choose(appRequest);
    expect(first?.providerId).toBe(OPUS.providerId);
    expect(first?.reason).toContain("Codex cannot start on this machine (failed: Host is not connected)");
    codexModels.mockImplementation(async () => listsAstra);
    clock.now += RUNNABILITY_RETRY_MS - 1;
    expect((await autopilot.choose(appRequest))?.providerId).toBe(OPUS.providerId);
    expect(codexModels).toHaveBeenCalledTimes(1);
    clock.now += 2;
    expect((await autopilot.choose(appRequest))?.providerId).toBe(CODEX_ASTRA.providerId);
    expect(codexModels).toHaveBeenCalledTimes(2);
  });

  it("decides as unknown instead of waiting past the cold-cache budget", async () => {
    vi.useFakeTimers();
    const never = new Promise<never>(() => undefined);
    const { autopilot } = setup({ models: () => never, readUsage: () => never });
    const pending = autopilot.choose(appRequest);
    await vi.advanceTimersByTimeAsync(COLD_WAIT_MS);
    const choice = await pending;
    expect(choice).toMatchObject({ providerId: OPUS.providerId, reasoningLevel: "high" });
    expect(choice?.reason).toContain("overall pace unknown");
  });

  it("logs and decides as unknown when usage cannot be read", async () => {
    const { autopilot, bb } = setup({ readUsage: async () => { throw new Error("collector down"); } });
    const choice = await autopilot.choose(appRequest);
    expect(choice?.providerId).toBe(OPUS.providerId);
    expect(bb.log.warn).toHaveBeenCalledWith(expect.stringContaining("collector down"));
  });

  it("logs and skips Codex when its model list fails", async () => {
    const { autopilot, bb } = setup({ models: async () => { throw new Error("host offline"); } });
    const choice = await autopilot.choose(appRequest);
    expect(choice?.providerId).toBe(OPUS.providerId);
    expect(choice?.reason).toContain("Codex skipped (could not list Codex's models on this machine)");
    expect(bb.log.warn).toHaveBeenCalledWith(expect.stringContaining("host offline"));
  });

  it("logs and falls back to Opus when the machine's agents cannot be listed", async () => {
    const { autopilot, bb } = setup({ list: async () => { throw new Error("host offline"); } });
    const choice = await autopilot.choose(appRequest);
    expect(choice?.providerId).toBe(OPUS.providerId);
    expect(choice?.reason).toContain("Codex skipped (could not check Codex on this machine yet)");
    expect(bb.log.warn).toHaveBeenCalledWith(expect.stringContaining("host offline"));
  });
});

describe("the autopilot shell on a running thread", () => {
  const turn = {
    threadId: "thr_1", projectId: "project", hostId: "mac", providerId: OPUS.providerId, model: OPUS.model,
    reasoningLevel: "low", source: "chooser",
  };

  it("answers the effort for a level its chooser picked, without checking the machine's agents", async () => {
    const { autopilot, bb } = setup();
    expect(await autopilot.chooseTurn(turn)).toEqual({ reasoningLevel: "medium", reason: "Claude weekly pace 1.00×: effort medium" });
    expect(bb.sdk.providers.list).not.toHaveBeenCalled();
  });

  it.each(["explicit", null, "client-preference"])("keeps the effort when the source is %s", async source => {
    const { autopilot } = setup();
    expect(await autopilot.chooseTurn({ ...turn, source })).toBeNull();
  });

  it("keeps the effort when usage cannot be read in time", async () => {
    const failing = setup({ readUsage: async () => { throw new Error("collector down"); } });
    expect(await failing.autopilot.chooseTurn(turn)).toBeNull();
    expect(failing.bb.log.warn).toHaveBeenCalledWith(expect.stringContaining("collector down"));
    vi.useFakeTimers();
    const slow = setup({ readUsage: () => new Promise<never>(() => undefined) });
    const pending = slow.autopilot.chooseTurn(turn);
    await vi.advanceTimersByTimeAsync(COLD_WAIT_MS);
    expect(await pending).toBeNull();
  });
});
