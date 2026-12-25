import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost, makeHostResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "./server";
import { bankedResetsHostContract } from "./lib/banked-resets-host-contract";
import type { NewThreadExecutionChooser, NewThreadExecutionRequest } from "./lib/new-thread-seam";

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

function bbCodex(method: string) {
  if (method.endsWith("listResources")) return { resources: [{
    id: "server-codex", providerId: "codex", label: "Codex", accountKey: "openai:chatgpt:uuid-2",
    scope: { kind: "host", hostId: "server", hostName: "Server" },
  }] };
  return { accountKey: "openai:chatgpt:uuid-2", observedAt: Date.now(), usage: {
    status: "ok", plan: null, accountEmail: null, planLabel: null,
    windows: [{ kind: "weekly", id: "0:Weekly limit", label: "Weekly limit", usedPercent: 55, resetsAt: "2026-11-24T00:00:00.000Z", model: null, cost: null }],
  } };
}

async function setup(options: { seam?: boolean; settings?: Record<string, boolean | string>; codex?: boolean; seamThrows?: boolean; hosts?: ReturnType<typeof makeHostResponse>[] } = {}) {
  vi.useFakeTimers({ now: Date.parse("2026-11-20T21:00:00Z"), toFake: ["Date"] });
  const callHost = vi.fn(async ({ input }: { input: unknown }) => {
    const { providerId } = bankedResetsHostContract.readUsage.input.parse(input);
    if (providerId !== "claude-code" && providerId !== "codex") throw new Error(`Usage Pace reads no usage for ${providerId}`);
    return { accountKey: "anthropic:account:uuid-1", usage: {
      status: "ok", plan: null, accountEmail: "one@example.test", planLabel: null,
      windows: [{ kind: "weekly", id: "0:Weekly limit", label: "Weekly limit", usedPercent: 60, resetsAt: "2026-11-24T00:00:00.000Z", model: null, cost: null }],
    } };
  });
  let behavior: { callRpc(method: string, input: unknown): Promise<unknown> } | null = null;
  const { bb, harness } = createFakePluginHost({
    pluginId: "usage-pace", settings: { grokUsage: false, ...options.settings },
    sdk: {
      hosts: { list: async () => options.hosts ?? [server] },
      providers: {
        list: async () => [{ id: "usage-pace-antigravity", available: true }, { id: "acp-antigravity", available: true }, { id: "codex", available: options.codex !== false }],
        models: async ({ providerId }: { providerId: string }) => ({ modelLoadError: null, models: [{ model: providerId === "codex" ? "gpt-6.3-astra" : "gemini-4-neon" }] }),
      },
      system: { config: async () => ({ primaryHostId: "server" }) },
      plugins: {
        experimental_discoverRpc: async () => [{ pluginId: "usage-pace", displayName: "Usage Pace" }, { pluginId: "provider-acp", displayName: "ACP providers" }, ...(options.codex === false ? [] : [{ pluginId: "provider-codex", displayName: "Codex" }])],
        callRpc: async ({ pluginId, method, input }: { pluginId: string; method: string; input: unknown }) =>
          pluginId === "provider-acp" ? bbAntigravity(method) : pluginId === "provider-codex" ? bbCodex(method) : behavior!.callRpc(method, input),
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
  const warn = vi.spyOn(bb.log, "warn");
  cleanups.push(() => harness.lifecycle.dispose());
  await plugin(bb);
  const choose = async (value: NewThreadExecutionRequest) => choosers[0]!(value, { signal: new AbortController().signal });
  return { harness, choosers, choose, warn };
}

describe("autopilot registration", () => {
  it("registers one chooser when the API exists and the setting is on", async () => {
    const { choosers } = await setup();
    expect(choosers).toHaveLength(1);
  });

  it("registers nothing on a bb without the API, and the CLI says nothing uses its choice", async () => {
    const { harness, choosers } = await setup({ seam: false });
    expect(choosers).toHaveLength(0);
    const result = await harness.behavior.runCli(["autopilot"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Not active: this bb has no new-thread chooser yet");
    expect(JSON.parse((await harness.behavior.runCli(["autopilot", "--json"])).stdout ?? "")).toMatchObject({ enabled: true, active: false });
  });

  it("does not register while the setting is off, then registers once when it is turned on", async () => {
    const { harness, choosers } = await setup({ settings: { autopilot: false } });
    expect(choosers).toHaveLength(0);
    await harness.behavior.setSettings({ autopilot: true });
    expect(choosers).toHaveLength(1);
    await harness.behavior.setSettings({ autopilotEffortBands: "1=low,high" });
    expect(choosers).toHaveLength(1);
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
  it("picks Codex Astra for a composer thread when its pace is lower, ignoring an idle Antigravity", async () => {
    const { choose } = await setup();
    const choice = await choose(request());
    expect(choice).toMatchObject({ providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "medium" });
    expect(choice?.reason).toMatch(/^Astra: weekly pace 0\.\d\d× vs Claude 1\.\d\d×; effort medium at overall pace 1\.\d\d×$/u);
  });

  it("picks Opus when Codex is not available on the machine", async () => {
    const { choose } = await setup({ codex: false });
    const choice = await choose(request());
    expect(choice).toMatchObject({ providerId: "pi", model: "claude-bridge/claude-opus-5-6" });
    expect(choice?.reason).toContain("Codex skipped (Codex is not available on this machine)");
  });

  it("leaves a spawn that names a model alone", async () => {
    const { choose } = await setup();
    expect(await choose(request({ origin: "cli", requested: { providerId: "codex", model: null, reasoningLevel: null } }))).toBeNull();
    expect(await choose(request({ origin: "cli", requested: { providerId: null, model: null, reasoningLevel: null } }))).not.toBeNull();
  });
});

describe("bb usage-pace autopilot", () => {
  it("prints the choice and the reason", async () => {
    const { harness } = await setup();
    const result = await harness.behavior.runCli(["autopilot"]);
    expect(result.exitCode).toBe(0);
    const [first, second] = (result.stdout ?? "").split("\n");
    expect(first).toBe("New threads get codex · gpt-6.3-astra at effort medium.");
    expect(second).toMatch(/^Why: Astra: weekly pace /u);
  });

  it("prints JSON for a named machine", async () => {
    const { harness } = await setup();
    for (const args of [["autopilot", "--json", "--host", "server"], ["autopilot", "--host=server", "--json"]]) {
      const output = JSON.parse((await harness.behavior.runCli(args)).stdout ?? "");
      expect(output).toMatchObject({ enabled: true, active: true, hostId: "server", choice: { providerId: "codex", reasoningLevel: "medium" } });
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
