import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { CHECKED_MODELS, autopilotApplies, capSubagentEffort, chooseExecution, chooseSubagentEffort, chooseTurnEffort, isEffort, runnability, runningEfforts, subagentKeepsModel, type AutopilotRequest, type AutopilotSettings, type MachineCheck, type ModelCatalog, type RunningEffort, type UsageReading } from "./autopilot";
import type { NewThreadExecutionChoice } from "./new-thread-seam";
import type { TurnReasoningLevelChoice, TurnReasoningLevelRequest } from "./turn-effort-seam";

export const COLD_WAIT_MS = 1_500;
export const RUNNABILITY_FRESH_MS = 5 * 60_000;
export const RUNNABILITY_RETRY_MS = 30_000;
export const RUNNABILITY_STALE_MS = 30 * 60_000;
const RUNNABILITY_READ_MS = 10_000;

type AutopilotBb = Pick<BbPluginApi, "sdk" | "log">;

export interface AutopilotDeps {
  bb: AutopilotBb;
  signal: AbortSignal;
  settings: () => AutopilotSettings;
  readUsage: () => Promise<UsageReading | null>;
  now?: () => number;
}

export interface Autopilot {
  choose(request: Pick<AutopilotRequest, "origin" | "requested" | "sources" | "parentThreadId"> & { hostId: string | null }): Promise<NewThreadExecutionChoice | null>;
  chooseTurn(turn: TurnReasoningLevelRequest): Promise<TurnReasoningLevelChoice | null>;
  running(hostId: string | null): Promise<RunningEffort[]>;
  warm(): void;
}

async function within<T>(ms: number, work: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>(resolve => {
    timer = setTimeout(resolve, ms, undefined);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function unchecked(reason: (agent: string) => string): MachineCheck {
  return new Map(CHECKED_MODELS.map(candidate => [candidate.providerId, { runnable: false, reason: reason(candidate.agent), settled: false }] as const));
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createAutopilot(deps: AutopilotDeps): Autopilot {
  const { bb, signal } = deps;
  const now = deps.now ?? Date.now;
  const known = new Map<string, { at: number; value: MachineCheck }>();
  const loading = new Map<string, Promise<void>>();

  async function readMachine(hostId: string): Promise<MachineCheck> {
    const read = AbortSignal.any([signal, AbortSignal.timeout(RUNNABILITY_READ_MS)]);
    const [providers, ...catalogs] = await Promise.all([
      bb.sdk.providers.list({ hostId, signal: read }),
      ...CHECKED_MODELS.map(candidate =>
        bb.sdk.providers.models({ hostId, providerId: candidate.providerId, signal: read }).catch((error: unknown): ModelCatalog | null => {
          bb.log.warn(`autopilot could not list ${candidate.agent}'s models on ${hostId}: ${messageOf(error)}`);
          return null;
        })),
    ]);
    const available = new Map(providers.map(entry => [entry.id, entry.available] as const));
    return new Map(CHECKED_MODELS.map((candidate, index) =>
      [candidate.providerId, runnability(candidate, available, catalogs[index] ?? null, "this machine")] as const));
  }

  function refresh(hostId: string): Promise<void> {
    const running = loading.get(hostId);
    if (running) return running;
    const started = readMachine(hostId)
      .then(value => {
        known.set(hostId, { at: now(), value });
      })
      .catch((error: unknown) => {
        bb.log.warn(`autopilot could not check the agents on ${hostId}: ${messageOf(error)}`);
      })
      .finally(() => {
        loading.delete(hostId);
      });
    loading.set(hostId, started);
    return started;
  }

  async function machineCheck(hostId: string): Promise<MachineCheck> {
    const entry = known.get(hostId);
    const age = entry ? now() - entry.at : Infinity;
    const blocked = entry !== undefined && [...entry.value.values()].some(check => !check.runnable && !check.settled);
    if (age > (blocked ? RUNNABILITY_RETRY_MS : RUNNABILITY_FRESH_MS)) {
      const refreshing = refresh(hostId);
      if (blocked || age > RUNNABILITY_STALE_MS) await within(COLD_WAIT_MS, refreshing);
    }
    const current = known.get(hostId);
    if (current && now() - current.at <= RUNNABILITY_STALE_MS) return current.value;
    return unchecked(agent => `could not check ${agent} on this machine yet`);
  }

  async function resolveHost(requested: string | null): Promise<string | null> {
    if (requested !== null) return requested;
    try {
      return (await bb.sdk.system.config({ signal })).primaryHostId;
    } catch (error) {
      bb.log.warn(`autopilot could not find the primary machine: ${messageOf(error)}`);
      return null;
    }
  }

  async function onMachine(requested: string | null): Promise<{ hostId: string | null; machine: MachineCheck }> {
    const hostId = await resolveHost(requested);
    if (hostId === null) return { hostId, machine: unchecked(agent => `no machine to check ${agent} on`) };
    return { hostId, machine: await machineCheck(hostId) };
  }

  async function usageSoon(): Promise<UsageReading | null> {
    const reading = deps.readUsage().catch((error: unknown) => {
      bb.log.warn(`autopilot could not read usage: ${messageOf(error)}`);
      return null;
    });
    return (await within(COLD_WAIT_MS, reading)) ?? null;
  }

  async function isSubagent(threadId: string): Promise<boolean> {
    const thread = await within(COLD_WAIT_MS, bb.sdk.threads.get({ threadId, signal }).catch((error: unknown) => {
      bb.log.warn(`autopilot could not read thread ${threadId}, so it caps its effort as a subagent's: ${messageOf(error)}`);
      return undefined;
    }));
    return thread === undefined || thread.parentThreadId !== null;
  }

  return {
    async chooseTurn(turn) {
      const settings = deps.settings();
      if (!settings.enabled || turn.source !== "chooser") return null;
      const input = { ...turn, usage: await usageSoon(), bands: settings.bands, now: now() };
      const choice = chooseTurnEffort(input);
      const level = choice?.reasoningLevel ?? turn.reasoningLevel;
      if (!isEffort(level) || capSubagentEffort(level) === level) return choice;
      return chooseTurnEffort({ ...input, subagent: await isSubagent(turn.threadId) });
    },
    async running(requested) {
      const [usage, hostId] = await Promise.all([usageSoon(), within(COLD_WAIT_MS, resolveHost(requested))]);
      return runningEfforts({ usage, hostId: hostId ?? requested, bands: deps.settings().bands, now: now() });
    },
    async choose(request) {
      const settings = deps.settings();
      if (subagentKeepsModel(settings, request)) {
        const [usage, hostId] = await Promise.all([usageSoon(), within(COLD_WAIT_MS, resolveHost(request.hostId))]);
        return chooseSubagentEffort({ usage, hostId: hostId ?? request.hostId, bands: settings.bands, settings, request, now: now() });
      }
      if (!autopilotApplies(settings, request)) return null;
      const [usage, machine] = await Promise.all([usageSoon(), within(COLD_WAIT_MS, onMachine(request.hostId))]);
      return chooseExecution({
        usage,
        machine: machine?.machine ?? unchecked(agent => `could not check ${agent} in time`),
        hostId: machine?.hostId ?? request.hostId,
        settings,
        request,
        now: now(),
      });
    },
    warm() {
      void deps.readUsage().catch(() => null);
      void onMachine(null);
    },
  };
}
