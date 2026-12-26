import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost, makeHostResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "./server";
import { bankedResetsHostContract } from "./lib/banked-resets-host-contract";
import type { NewThreadExecutionChooser, NewThreadExecutionRequest } from "./lib/new-thread-seam";
import type { TurnReasoningLevelChooser, TurnReasoningLevelRequest } from "./lib/turn-effort-seam";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanups.splice(0)) await dispose();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const server = makeHostResponse({ id: "server", name: "Server", status: "connected" });

const request = (overrides: Partial<NewThreadExecutionRequest> = {}): NewThreadExecutionRequest => ({
  projectId: "project", hostId: "server", origin: "app", originPluginId: null, parentThreadId: null,
  requested: { providerId: "claude-code", model: "sonnet", reasoningLevel: null },
  sources: { providerId: "client-preference", model: "client-preference", reasoningLevel: null },
  ...overrides,
});

const runningTurn = (overrides: Partial<TurnReasoningLevelRequest> = {}): TurnReasoningLevelRequest => ({
  threadId: "thr_1", projectId: "project", hostId: "server", providerId: "pi", model: "claude-bridge/claude-opus-5-6",
  reasoningLevel: "high", source: "chooser",
  ...overrides,
});

const BB_ANTIGRAVITY_RESOURCE = JSON.stringify(["server", "acp-antigravity"]);

function bbAntigravity(method: string) {
  if (method.endsWith("listResources")) return { resources: [{
    id: BB_ANTIGRAVITY_RESOURCE, providerId: "acp-antigravity", label: "Antigravity", accountKey: null,
    scope: { kind: "host", hostId: "server", hostName: "Server" },
  }] };
  return { accountKey: null, observedAt: Date.now(), usage: {
    status: "ok", plan: null, accountEmail: null, planLabel: null,
    windows: [
      { kind: "weekly", id: "0:Gemini Models: Weekly Limit", label: "Gemini Models: Weekly Limit", usedPercent: 1, resetsAt: "2026-11-28T00:32:03.000Z", model: "Gemini", cost: null },
      { kind: "five-hour", id: "1:Gemini Models: Five Hour Limit", label: "Gemini Models: Five Hour Limit", usedPercent: 1.01, resetsAt: "2026-11-21T05:32:03.000Z", model: "Gemini", cost: null },
      { kind: "weekly", id: "2:Claude and GPT models: Weekly Limit", label: "Claude and GPT models: Weekly Limit", usedPercent: 0, resetsAt: "2026-11-28T00:35:39.000Z", model: "Claude and GPT", cost: null },
    ],
  } };
}

function bbCodex(method: string, usedPercent: number) {
  if (method.endsWith("listResources")) return { resources: [{
    id: "server-codex", providerId: "codex", label: "Codex", accountKey: "openai:chatgpt:uuid-2",
    scope: { kind: "host", hostId: "server", hostName: "Server" },
  }] };
  return { accountKey: "openai:chatgpt:uuid-2", observedAt: Date.now(), usage: {
    status: "ok", plan: null, accountEmail: null, planLabel: null,
    windows: [{ kind: "weekly", id: "0:Weekly limit", label: "Weekly limit", usedPercent, resetsAt: "2026-11-24T00:00:00.000Z", model: null, cost: null }],
  } };
}

interface SetupOptions {
  seam?: boolean;
  turnSeam?: boolean;
  turnSeamThrows?: boolean;
  settings?: Record<string, boolean | string>;
  codex?: boolean;
  listsAstra?: boolean;
  seamThrows?: boolean;
  hosts?: ReturnType<typeof makeHostResponse>[];
  used?: { "claude-code": number; codex: number };
}

async function setup(options: SetupOptions = {}) {
  const used = options.used ?? { "claude-code": 60, codex: 55 };
  vi.useFakeTimers({ now: Date.parse("2026-11-20T21:00:00Z"), toFake: ["Date"] });
  const callHost = vi.fn(async ({ input }: { input: unknown }) => {
    const { providerId } = bankedResetsHostContract.readUsage.input.parse(input);
    if (providerId !== "claude-code" && providerId !== "codex") throw new Error(`Usage Pace reads no usage for ${providerId}`);
    return { accountKey: "anthropic:account:uuid-1", usage: {
      status: "ok", plan: null, accountEmail: "one@example.test", planLabel: null,
      windows: [{ kind: "weekly", id: "0:Weekly limit", label: "Weekly limit", usedPercent: used[providerId], resetsAt: "2026-11-24T00:00:00.000Z", model: null, cost: null }],
    } };
  });
  let behavior: { callRpc(method: string, input: unknown): Promise<unknown> } | null = null;
  const { bb, harness } = createFakePluginHost({
    pluginId: "usage-pace", settings: { grokUsage: false, ...options.settings },
    sdk: {
      threads: { get: async ({ threadId }: { threadId: string }) => ({ id: threadId, parentThreadId: threadId === "thr_child" ? "thr_1" : null }) },
      hosts: { list: async () => options.hosts ?? [server] },
      providers: {
        list: async () => [{ id: "usage-pace-antigravity", available: true }, { id: "acp-antigravity", available: true }, { id: "pi", available: true }],
        models: async ({ providerId }: { providerId: string }) => ({ modelLoadError: null, models: [{ model: providerId === "pi" && options.listsAstra !== false ? "openai-codex/gpt-6.3-astra" : "gemini-4-neon" }] }),
      },
      system: { config: async () => ({ primaryHostId: "server" }) },
      plugins: {
        experimental_discoverRpc: async () => [{ pluginId: "usage-pace", displayName: "Usage Pace" }, { pluginId: "provider-acp", displayName: "ACP providers" }, ...(options.codex === false ? [] : [{ pluginId: "provider-codex", displayName: "Codex" }])],
        callRpc: async ({ pluginId, method, input }: { pluginId: string; method: string; input: unknown }) =>
          pluginId === "provider-acp" ? bbAntigravity(method) : pluginId === "provider-codex" ? bbCodex(method, used.codex) : behavior!.callRpc(method, input),
      },
    },
    experimental_callHostRpc: callHost,
  });
  behavior = harness.behavior;
  const choosers: NewThreadExecutionChooser[] = [];
  if (options.seam !== false) {
    Object.assign(bb.providers, {
      experimental_chooseNewThreadExecution: (chooser: NewThreadExecutionChooser) => {
        if (options.seamThrows) throw new Error("another plugin already chooses");
        choosers.push(chooser);
      },
    });
  }
  const turnChoosers: TurnReasoningLevelChooser[] = [];
  if (options.turnSeam !== false) {
    Object.assign(bb.providers, {
      experimental_chooseTurnReasoningLevel: (chooser: TurnReasoningLevelChooser) => {
        if (options.turnSeamThrows) throw new Error("another plugin already chooses turns");
        turnChoosers.push(chooser);
      },
    });
  }
  const warn = vi.spyOn(bb.log, "warn");
  const info = vi.spyOn(bb.log, "info");
  cleanups.push(() => harness.lifecycle.dispose());
  await plugin(bb);
  const choose = async (value: NewThreadExecutionRequest) => choosers[0]!(value, { signal: new AbortController().signal });
  const chooseTurn = async (value: TurnReasoningLevelRequest) => turnChoosers[0]!(value, { signal: new AbortController().signal });
  return { harness, choosers, turnChoosers, choose, chooseTurn, warn, info };
}

describe("autopilot registration", () => {
  it("registers both choosers when the APIs exist and the setting is on", async () => {
    const { choosers, turnChoosers } = await setup();
    expect(choosers).toHaveLength(1);
    expect(turnChoosers).toHaveLength(1);
  });

  it("still chooses for new threads on a bb that does not ask before a turn, and says so once", async () => {
    const { harness, choose, turnChoosers, info } = await setup({ turnSeam: false });
    expect(turnChoosers).toHaveLength(0);
    expect(await choose(request())).not.toBeNull();
    await harness.behavior.setSettings({ autopilotEffortBands: "1=low,high" });
    expect(info.mock.calls.filter(([message]) => String(message).includes("does not ask before a turn yet"))).toHaveLength(1);
    const text = (await harness.behavior.runCli(["autopilot"])).stdout ?? "";
    expect(text).toContain("\nRunning threads keep their effort: this bb does not ask before a turn yet.");
    expect(JSON.parse((await harness.behavior.runCli(["autopilot", "--json"])).stdout ?? "")).toMatchObject({ active: true, running: { active: false } });
  });

  it("keeps the new-thread chooser when another plugin holds the turn chooser", async () => {
    const { harness, choose, turnChoosers, warn } = await setup({ turnSeamThrows: true });
    expect(turnChoosers).toHaveLength(0);
    expect(await choose(request())).not.toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("turn chooser: another plugin already chooses turns"));
    const text = (await harness.behavior.runCli(["autopilot"])).stdout ?? "";
    expect(text).toContain("Running threads keep their effort: Usage Pace could not register its turn chooser");
    expect(text).not.toContain("Not active");
    expect(JSON.parse((await harness.behavior.runCli(["autopilot", "--json"])).stdout ?? "")).toMatchObject({ active: true, running: { active: false } });
  });

  it("adjusts running threads on a bb that only has the turn chooser", async () => {
    const { harness, choosers, turnChoosers } = await setup({ seam: false });
    expect(choosers).toHaveLength(0);
    expect(turnChoosers).toHaveLength(1);
    const output = JSON.parse((await harness.behavior.runCli(["autopilot", "--json"])).stdout ?? "");
    expect(output).toMatchObject({ active: false, running: { active: true } });
  });

  it("registers nothing on a bb without the API, and the CLI says nothing uses its choice", async () => {
    const { harness, choosers } = await setup({ seam: false, turnSeam: false });
    expect(choosers).toHaveLength(0);
    const result = await harness.behavior.runCli(["autopilot"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Not active: this bb has no new-thread chooser yet");
    expect(JSON.parse((await harness.behavior.runCli(["autopilot", "--json"])).stdout ?? "")).toMatchObject({ enabled: true, active: false });
  });

  it("does not register while the setting is off, then registers once when it is turned on", async () => {
    const { harness, choosers, turnChoosers } = await setup({ settings: { autopilot: false } });
    expect(choosers).toHaveLength(0);
    expect(turnChoosers).toHaveLength(0);
    await harness.behavior.setSettings({ autopilot: true });
    expect(choosers).toHaveLength(1);
    expect(turnChoosers).toHaveLength(1);
    await harness.behavior.setSettings({ autopilotEffortBands: "1=low,high" });
    expect(choosers).toHaveLength(1);
    expect(turnChoosers).toHaveLength(1);
  });

  it("keeps loading when another plugin already holds the chooser", async () => {
    const { choosers, warn } = await setup({ seamThrows: true });
    expect(choosers).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("another plugin already chooses"));
  });

  it("returns null once the setting is turned off, since the seam cannot unregister", async () => {
    const { harness, choose } = await setup();
    expect(await choose(request())).not.toBeNull();
    await harness.behavior.setSettings({ autopilot: false });
    expect(await choose(request())).toBeNull();
  });

  it("warns about bad effort bands and keeps the default", async () => {
    const { harness, warn, choose } = await setup({ settings: { autopilotEffortBands: "0.5=huge,low" } });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Ignoring the effort bands"));
    expect(await choose(request())).toMatchObject({ reasoningLevel: "medium" });
    await harness.behavior.setSettings({ autopilotEffortBands: "9=low,low" });
    expect(await choose(request())).toMatchObject({ reasoningLevel: "low" });
  });
});

describe("autopilot choices", () => {
  it("picks Astra on Pi for a composer thread when its pace is lower, ignoring an idle Antigravity", async () => {
    const { choose } = await setup();
    const choice = await choose(request());
    expect(choice).toEqual({ providerId: "pi", model: "openai-codex/gpt-6.3-astra", reasoningLevel: "medium", reason: expect.any(String) });
    expect(choice?.reason).toMatch(/^Astra: weekly pace 0\.\d\d× vs Claude 1\.\d\d×; effort medium, budget pressure 1\.\d\d×$/u);
  });

  it("picks Opus when Pi lacks Astra", async () => {
    const { choose } = await setup({ listsAstra: false });
    const choice = await choose(request());
    expect(choice).toMatchObject({ providerId: "pi", model: "claude-bridge/claude-opus-5-6" });
    expect(choice?.reason).toContain("Codex skipped (Pi does not list openai-codex/gpt-6.3-astra on this machine)");
  });

  it("leaves a spawn that names a model alone", async () => {
    const { choose } = await setup();
    expect(await choose(request({ origin: "cli", requested: { providerId: "codex", model: null, reasoningLevel: null } }))).toBeNull();
    expect(await choose(request({ origin: "cli", requested: { providerId: null, model: null, reasoningLevel: null } }))).not.toBeNull();
  });
});

describe("autopilot on running threads", () => {
  const apart = { "claude-code": 1.66, codex: 73.63 };

  it("gives a subagent that names only its model that subscription's effort, capped at xhigh on every turn", async () => {
    const { choose, chooseTurn } = await setup({ used: apart });
    const spawn = (model: string, reasoningLevel: string | null = null) => choose(request({ origin: "cli", parentThreadId: "thr_1", requested: { providerId: "pi", model, reasoningLevel }, sources: { providerId: "explicit", model: "explicit", reasoningLevel: reasoningLevel && "explicit" } }));
    expect(await spawn("openai-codex/gpt-6.3-astra")).toMatchObject({ providerId: "pi", model: "openai-codex/gpt-6.3-astra", reasoningLevel: "low" });
    expect(await spawn("claude-bridge/claude-sonnet-5-6")).toMatchObject({ model: "claude-bridge/claude-sonnet-5-6", reasoningLevel: "xhigh" });
    expect(await spawn("openai-codex/gpt-6.3-astra", "xhigh")).toBeNull();
    expect((await chooseTurn(runningTurn({ threadId: "thr_child" })))?.reasoningLevel).toBe("xhigh");
    expect((await chooseTurn(runningTurn()))?.reasoningLevel).toBe("max");
  });

  it("lists the subagent models it covers only while both choosers work", async () => {
    const covered = async (options: SetupOptions) => JSON.parse((await (await setup(options)).harness.behavior.runCli(["autopilot", "--json"])).stdout ?? "").subagentEffortModels;
    expect(await covered({})).toEqual(["claude-bridge/", "openai-codex/"]);
    expect(await covered({ seam: false })).toEqual([]);
    expect(await covered({ turnSeam: false })).toEqual([]);
    expect(await covered({ settings: { autopilot: false } })).toEqual([]);
  });

  it("adjusts a thread whose effort its chooser picked, from that thread's own subscription", async () => {
    const { chooseTurn } = await setup({ used: apart });
    expect(await chooseTurn(runningTurn())).toEqual({ reasoningLevel: "max", reason: "Claude budget pressure 0.45×: effort max" });
    expect(await chooseTurn(runningTurn({ providerId: "codex", model: "gpt-6.3-astra" }))).toEqual({ reasoningLevel: "low", reason: "Codex budget pressure 1.69×: effort low" });
    expect(await chooseTurn(runningTurn({ source: "explicit" }))).toBeNull();
    expect(await chooseTurn(runningTurn({ source: null }))).toBeNull();
  });

  it("keeps every effort while autopilot is off, and adjusts again once it is back on", async () => {
    const { harness, chooseTurn } = await setup({ used: apart });
    await harness.behavior.setSettings({ autopilot: false });
    for (const source of ["chooser", "explicit", null]) expect(await chooseTurn(runningTurn({ source }))).toBeNull();
    await harness.behavior.setSettings({ autopilot: true });
    expect(await chooseTurn(runningTurn())).toMatchObject({ reasoningLevel: "max" });
  });

  it("says that an unknown budget keeps the effort", async () => {
    const { harness } = await setup({ used: apart, codex: false, hosts: [] });
    expect((await harness.behavior.runCli(["autopilot"])).stdout?.split("\n").at(-1)).toBe("Running threads whose effort Autopilot chose get, before each turn: Claude budget unknown (its threads keep their effort), Codex budget unknown (its threads keep their effort).");
  });

  it("prints what running threads get", async () => {
    const { harness } = await setup({ used: apart });
    const text = (await harness.behavior.runCli(["autopilot"])).stdout ?? "";
    expect(text.split("\n").at(-1)).toBe("Running threads whose effort Autopilot chose get, before each turn: Claude max (budget pressure 0.45×), Codex low (budget pressure 1.69×).");
    const output = JSON.parse((await harness.behavior.runCli(["autopilot", "--json"])).stdout ?? "");
    expect(output.running).toEqual({
      active: true,
      efforts: [
        { subscription: "Claude", pace: expect.closeTo(0.03, 2), budgetPressure: expect.closeTo(0.45, 2), reasoningLevel: "max" },
        { subscription: "Codex", pace: expect.closeTo(1.33, 2), budgetPressure: expect.closeTo(1.69, 2), reasoningLevel: "low" },
      ],
    });
  });

  it("says running threads keep their effort while autopilot is off", async () => {
    const { harness } = await setup({ used: apart });
    await harness.behavior.setSettings({ autopilot: false });
    expect((await harness.behavior.runCli(["autopilot"])).stdout).toContain("\nRunning threads keep their effort.");
    expect(JSON.parse((await harness.behavior.runCli(["autopilot", "--json"])).stdout ?? "").running).toEqual({ active: false, efforts: [] });
  });
});

describe("bb usage-pace autopilot", () => {
  it("prints the choice and the reason", async () => {
    const { harness } = await setup();
    const result = await harness.behavior.runCli(["autopilot"]);
    expect(result.exitCode).toBe(0);
    const [first, second] = (result.stdout ?? "").split("\n");
    expect(first).toBe("New threads get pi · openai-codex/gpt-6.3-astra at effort medium.");
    expect(second).toMatch(/^Why: Astra: weekly pace /u);
  });

  it("prints JSON for a named machine", async () => {
    const { harness } = await setup();
    for (const args of [["autopilot", "--json", "--host", "server"], ["autopilot", "--host=server", "--json"]]) {
      const output = JSON.parse((await harness.behavior.runCli(args)).stdout ?? "");
      expect(output).toMatchObject({ enabled: true, active: true, hostId: "server", choice: { providerId: "pi", model: "openai-codex/gpt-6.3-astra", reasoningLevel: "medium" } });
    }
  });

  it("gives a machine's name the same choice as its id", async () => {
    const { harness } = await setup();
    const byId = JSON.parse((await harness.behavior.runCli(["autopilot", "--json", "--host", "server"])).stdout ?? "");
    const byName = JSON.parse((await harness.behavior.runCli(["autopilot", "--json", "--host", "Server"])).stdout ?? "");
    expect(byName).toEqual(byId);
  });

  it("prefers an exact id over another machine's name", async () => {
    const other = makeHostResponse({ id: "other", name: "server", status: "connected" });
    const { harness } = await setup({ hosts: [server, other] });
    expect(JSON.parse((await harness.behavior.runCli(["autopilot", "--json", "--host", "server"])).stdout ?? "")).toMatchObject({ hostId: "server" });
  });

  it("fails on an unknown or ambiguous machine before choosing", async () => {
    const twin = makeHostResponse({ id: "twin", name: "Server", status: "connected" });
    const { harness } = await setup({ hosts: [server, twin] });
    const unknown = await harness.behavior.runCli(["autopilot", "--json", "--host", "nosuchmachine"]);
    expect(unknown).toMatchObject({ exitCode: 1, stdout: "" });
    expect(unknown.stderr).toContain("Machine 'nosuchmachine' was not found. Available machines: Server (server), Server (twin).");
    const ambiguous = await harness.behavior.runCli(["autopilot", "--host", "Server"]);
    expect(ambiguous.exitCode).toBe(1);
    expect(ambiguous.stderr).toContain("Machine name 'Server' is ambiguous. Matches: Server (server), Server (twin).");
  });

  it("says autopilot is off when the setting is off", async () => {
    const { harness } = await setup({ settings: { autopilot: false } });
    expect((await harness.behavior.runCli(["autopilot"])).stdout).toContain("Autopilot is off");
    expect(JSON.parse((await harness.behavior.runCli(["autopilot", "--json"])).stdout ?? "")).toMatchObject({ enabled: false, choice: null });
  });

  it("rejects unknown arguments and a --host with no value", async () => {
    const { harness } = await setup();
    const unknown = await harness.behavior.runCli(["autopilot", "--bogus"]);
    expect(unknown.exitCode).toBe(1);
    expect(unknown.stderr).toContain("bb usage-pace autopilot [--json] [--host <id-or-name>]");
    const missing = await harness.behavior.runCli(["autopilot", "--host"]);
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr).toContain("--host needs a machine id");
  });
});
