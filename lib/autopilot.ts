import type { NewThreadExecutionRequest } from "./new-thread-seam";
import type { TurnReasoningLevelChoice, TurnReasoningLevelRequest } from "./turn-effort-seam";
import { formatMoment, MIN_ELAPSED_FRACTION, paceForWindows } from "./pace";
import { isWeeklyWindow, observationTime, usableOnHost, usageIsStale, type UsageAccount, type UsageWindow } from "./usage-accounts";

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export interface AutopilotModel {
  name: string;
  subscription: string;
  agent: string;
  providerId: string;
  model: string;
  efforts: readonly Effort[];
}

export const OPUS: AutopilotModel = {
  name: "Opus",
  subscription: "Claude",
  agent: "Pi",
  providerId: "pi",
  model: "claude-bridge/claude-opus-5-6",
  efforts: EFFORTS,
};

export const CODEX_ASTRA: AutopilotModel = {
  name: "Astra",
  subscription: "Codex",
  agent: "Pi",
  providerId: "pi",
  model: "openai-codex/gpt-6.3-astra",
  efforts: EFFORTS,
};

export const CHECKED_MODELS = [CODEX_ASTRA] as const;

export const FIVE_HOUR_LIMIT_PERCENT = 85;
export const WEEKLY_LIMIT_PERCENT = 90;
export const TIE_PACE = 0.02;
export const UNKNOWN_EFFORT: Effort = "high";
export const SUBAGENT_TOP_EFFORT: Effort = "xhigh";
const SUBAGENT_PROVIDER = "pi";
export const DEFAULT_BANDS_TEXT = "0.7=max,0.9=xhigh,1.0=high,1.2=medium,low";

const CLAUDE_USAGE_ID = "claude-code";
const CODEX_USAGE_ID = "codex";

export interface EffortBands {
  steps: readonly { below: number; level: Effort }[];
  rest: Effort;
}

export const isEffort = (value: string): value is Effort => (EFFORTS as readonly string[]).includes(value);

function parseBands(text: string): EffortBands | string {
  const entries = text.split(",").map(entry => entry.trim()).filter(entry => entry !== "");
  const rest = entries.pop();
  if (rest === undefined) return "it is empty";
  if (!isEffort(rest)) return `the last entry must be a bare level (${EFFORTS.join(", ")}), not "${rest}"`;
  const steps: { below: number; level: Effort }[] = [];
  for (const entry of entries) {
    const [threshold, level, ...extra] = entry.split("=").map(part => part.trim());
    const below = Number(threshold);
    if (level === undefined || extra.length > 0 || threshold === "" || !Number.isFinite(below) || below <= 0) {
      return `"${entry}" is not pace=level`;
    }
    if (!isEffort(level)) return `"${level}" is not a level (${EFFORTS.join(", ")})`;
    if (steps.length > 0 && below <= steps[steps.length - 1]!.below) return `"${entry}" must be above the entry before it`;
    steps.push({ below, level });
  }
  return { steps, rest };
}

export function parseEffortBands(text: string): { bands: EffortBands; warning: string | null } {
  const fallback = parseBands(DEFAULT_BANDS_TEXT) as EffortBands;
  if (text.trim() === "") return { bands: fallback, warning: null };
  const parsed = parseBands(text);
  if (typeof parsed === "string") {
    return { bands: fallback, warning: `Ignoring the effort bands "${text}": ${parsed}. Using ${DEFAULT_BANDS_TEXT}.` };
  }
  return { bands: parsed, warning: null };
}

type BudgetPressure = number | "exhausted" | null;

export function effortForPressure(bands: EffortBands, pressure: BudgetPressure): Effort {
  if (pressure === null) return UNKNOWN_EFFORT;
  if (pressure === "exhausted") return bands.rest;
  return bands.steps.find(step => pressure < step.below)?.level ?? bands.rest;
}

export function describeBudget(pressure: BudgetPressure): string {
  if (pressure === null) return "budget unknown";
  return pressure === "exhausted" ? "budget exhausted" : `budget pressure ${times(pressure)}`;
}

export function capSubagentEffort(wanted: Effort): Effort {
  return EFFORTS.indexOf(wanted) > EFFORTS.indexOf(SUBAGENT_TOP_EFFORT) ? SUBAGENT_TOP_EFFORT : wanted;
}

export function clampEffort(model: AutopilotModel, wanted: Effort): Effort {
  const rank = EFFORTS.indexOf(wanted);
  const allowed = EFFORTS.filter((level, index) => index <= rank && model.efforts.includes(level));
  return allowed[allowed.length - 1] ?? model.efforts[0]!;
}

export type Runnability = { runnable: true } | { runnable: false; reason: string; settled: boolean };

export interface ModelCatalog {
  modelLoadError: { code: string; detail?: string | null } | null;
  models: readonly { model: string }[];
}

export function runnability(
  candidate: AutopilotModel,
  providers: ReadonlyMap<string, boolean> | null,
  catalog: ModelCatalog | null,
  where: string,
): Runnability {
  const failed = (reason: string): Runnability => ({ runnable: false, reason, settled: false });
  const absent = (reason: string): Runnability => ({ runnable: false, reason, settled: true });
  const { agent } = candidate;
  if (providers === null) return failed(`could not check ${agent} on ${where}`);
  if (providers.get(candidate.providerId) !== true) return absent(`${agent} is not available on ${where}`);
  if (catalog === null) return failed(`could not list ${agent}'s models on ${where}`);
  if (catalog.modelLoadError !== null) {
    const { code, detail } = catalog.modelLoadError;
    return failed(`${agent} cannot start on ${where} (${detail ? `${code}: ${detail}` : code})`);
  }
  if (!catalog.models.some(entry => entry.model === candidate.model)) return absent(`${agent} does not list ${candidate.model} on ${where}`);
  return { runnable: true };
}

export interface UsageReading {
  accounts: readonly UsageAccount[];
  fetchedAt: string;
}

export interface AutopilotSettings {
  enabled: boolean;
  bands: EffortBands;
}

export type AutopilotRequest = Pick<NewThreadExecutionRequest, "origin" | "requested" | "sources" | "parentThreadId">;

export type MachineCheck = ReadonlyMap<string, Runnability>;

export interface AutopilotInput {
  usage: UsageReading | null;
  machine: MachineCheck;
  hostId: string | null;
  settings: AutopilotSettings;
  request: AutopilotRequest;
  now: number;
}

export interface AutopilotChoice {
  providerId: string;
  model: string;
  reasoningLevel: Effort;
  reason: string;
}

export function autopilotApplies(settings: Pick<AutopilotSettings, "enabled">, request: Omit<AutopilotRequest, "parentThreadId">): boolean {
  if (!settings.enabled) return false;
  if (request.origin === "app") return request.sources.providerId !== "explicit" && request.sources.model !== "explicit";
  return request.requested.providerId === null && request.requested.model === null;
}

interface SubPace {
  pace: number | null;
  weight: number;
  timeLeftPercent: number;
  quotaLeftPercent: number;
}

function budgetPressure(parts: SubPace[]): BudgetPressure {
  if (parts.length === 0) return null;
  const quota = parts.reduce((sum, part) => sum + part.weight * part.quotaLeftPercent, 0);
  if (quota === 0) return "exhausted";
  const time = parts.reduce((sum, part) => sum + part.weight * part.timeLeftPercent, 0);
  return time / quota;
}

interface Standing {
  pace: number | null;
  subPaces: SubPace[];
  blocked: string | null;
  savedResetBy?: number;
}

const percent = (value: number) => `${Math.round(value)}%`;
export const times = (value: number) => `${value.toFixed(2)}×`;

function availableOnHost(account: UsageAccount, hostId: string | null): boolean {
  return hostId === null || usableOnHost(account, hostId);
}

function weeklyOf(account: UsageAccount, belongs: (window: UsageWindow) => boolean): UsageWindow | undefined {
  return account.windows.find(window => belongs(window) && isWeeklyWindow(window));
}

function fiveHourOf(account: UsageAccount, belongs: (window: UsageWindow) => boolean): UsageWindow | undefined {
  return account.windows.find(window => belongs(window) && (window.kind === "five-hour" || /\b5h\b/iu.test(window.label)));
}

function weeklyPace(account: UsageAccount, window: UsageWindow, fetchedAt: string, now: number) {
  const pace = paceForWindows([window], observationTime(account, fetchedAt, now))[0];
  if (!pace) return null;
  return {
    used: window.usedPercent / 100,
    elapsed: pace.ratio === null ? Math.max(pace.elapsedFraction, MIN_ELAPSED_FRACTION) : pace.elapsedFraction,
    ratio: pace.ratio,
    timeLeftPercent: 100 * pace.remainingMs / pace.windowMs,
    quotaLeftPercent: pace.leftPercent,
  };
}

function pacedRatio(parts: { weight: number; used: number; elapsed: number }[]): number | null {
  const budget = parts.reduce((sum, part) => sum + part.weight * part.elapsed, 0);
  if (parts.length === 0 || budget <= 0) return null;
  return parts.reduce((sum, part) => sum + part.weight * part.used, 0) / budget;
}

function poolStanding(usageId: string, usage: UsageReading, hostId: string | null, now: number): Standing {
  const healthy = usage.accounts.filter(account =>
    account.id === usageId
    && account.status === "ok"
    && !usageIsStale(account, now)
    && availableOnHost(account, hostId));
  const shared = (window: UsageWindow) => window.model == null;
  const weekly = healthy.flatMap(account => {
    const window = weeklyOf(account, shared);
    return window ? [{ account, window }] : [];
  });
  if (weekly.length === 0) return { pace: null, subPaces: [], blocked: null };
  const weightOf = (account: UsageAccount) => account.weight ?? 1;
  const totalWeight = weekly.reduce((sum, { account }) => sum + weightOf(account), 0);
  const used = weekly.reduce((sum, { account, window }) => sum + weightOf(account) * window.usedPercent, 0) / totalWeight;
  const parts = weekly.map(({ account, window }) => ({ weight: weightOf(account), reading: weeklyPace(account, window, usage.fetchedAt, now) }));
  const pace = parts.every(part => part.reading !== null)
    ? pacedRatio(parts.map(part => ({ weight: part.weight, ...part.reading! })))
    : null;
  const subPaces = parts.flatMap(({ reading, weight }) => {
    if (reading === null) return [];
    const { ratio, timeLeftPercent, quotaLeftPercent } = reading;
    return [{ pace: ratio, weight, timeLeftPercent, quotaLeftPercent }];
  });
  const fiveHours = weekly.map(({ account }) => fiveHourOf(account, shared));
  const savedResets = weekly.map(({ window }) => Date.parse(window.savedResetExpiresAt ?? ""));
  const announced = usageId === CODEX_USAGE_ID && weekly.every(({ window }) => Date.parse(window.announcedResetAt ?? "") > now);
  const weeklyLimit = announced || savedResets.every(Number.isFinite) ? 100 : WEEKLY_LIMIT_PERCENT;
  const savedResetBy = Math.min(...savedResets.filter((at, index) => at < Date.parse(weekly[index]!.window.resetsAt ?? "")));
  const blocked =
    used >= weeklyLimit ? `weekly ${percent(used)} used`
      : fiveHours.every(window => window !== undefined && window.usedPercent >= FIVE_HOUR_LIMIT_PERCENT) ? `5h window at ${FIVE_HOUR_LIMIT_PERCENT}% or more on every account`
        : null;
  return { pace, subPaces, blocked, ...(Number.isFinite(savedResetBy) ? { savedResetBy } : {}) };
}

function weightedMean(parts: SubPace[]): number | null {
  const known = parts.flatMap(({ pace, weight }) => pace === null ? [] : [{ pace, weight }]);
  const total = known.reduce((sum, part) => sum + part.weight, 0);
  return total <= 0 ? null : known.reduce((sum, part) => sum + part.weight * part.pace, 0) / total;
}

const namedEffort = (level: string | null): Effort | null => (level !== null && isEffort(level) ? level : null);

interface Subscription {
  model: AutopilotModel;
  modelPrefix: string;
  usageId: string;
}

const SUBSCRIPTIONS = [
  { model: OPUS, modelPrefix: "claude-bridge/", usageId: CLAUDE_USAGE_ID },
  { model: CODEX_ASTRA, modelPrefix: "openai-codex/", usageId: CODEX_USAGE_ID },
] as const satisfies readonly Subscription[];

export const SUBAGENT_EFFORT_MODELS = SUBSCRIPTIONS.map(subscription => subscription.modelPrefix);

function subscriptionFor(providerId: string, model: string): Subscription | undefined {
  return SUBSCRIPTIONS.find(candidate =>
    providerId === CODEX_USAGE_ID
      ? candidate.usageId === CODEX_USAGE_ID
      : candidate.model.providerId === providerId && model.startsWith(candidate.modelPrefix));
}

interface Candidate {
  model: AutopilotModel;
  standing: Standing;
  skipped: string | null;
}

const UNKNOWN: Standing = { pace: null, subPaces: [], blocked: null };

function checkedCandidate(model: AutopilotModel, standing: Standing, machine: MachineCheck): Candidate {
  const check = machine.get(model.providerId) ?? { runnable: false, reason: `could not check ${model.agent} in time`, settled: false };
  const skipped =
    standing.blocked !== null ? standing.blocked
      : !check.runnable ? check.reason
        : standing.pace === null ? "its usage is unknown"
          : null;
  return { model, standing, skipped };
}

function standingOf(subscription: Subscription, usage: UsageReading | null, hostId: string | null, now: number): Standing {
  return usage ? poolStanding(subscription.usageId, usage, hostId, now) : UNKNOWN;
}

function candidates(input: AutopilotInput): { claude: Candidate; all: Candidate[] } {
  const read = (subscription: Subscription) => standingOf(subscription, input.usage, input.hostId, input.now);
  const [fallback, ...checked] = SUBSCRIPTIONS;
  const standing = read(fallback);
  const claude = { model: fallback.model, standing, skipped: standing.blocked };
  return { claude, all: [claude, ...checked.map(subscription => checkedCandidate(subscription.model, read(subscription), input.machine))] };
}

const paceText = (candidate: Candidate) =>
  candidate.standing.pace === null ? `${candidate.model.subscription} usage unknown` : `${candidate.model.subscription} ${times(candidate.standing.pace)}`;

function pick({ claude, all }: ReturnType<typeof candidates>): { winner: Candidate; why: string } {
  const eligible = all.filter(candidate => candidate.skipped === null);
  const skipNotes = all
    .filter(candidate => candidate.skipped !== null)
    .map(candidate => `; ${candidate.model.subscription} skipped (${candidate.skipped})`)
    .join("");
  if (eligible.length === 0) {
    return { winner: claude, why: `all skipped (${all.map(candidate => `${candidate.model.subscription}: ${candidate.skipped}`).join("; ")})` };
  }
  if (claude.skipped === null && claude.standing.pace === null) {
    const others = eligible.filter(candidate => candidate !== claude).map(paceText);
    return { winner: claude, why: `Claude usage unknown${others.length > 0 ? `, vs ${others.join(", ")}` : ""}${skipNotes}` };
  }
  const paceOf = (candidate: Candidate) => candidate.standing.pace!;
  const lowest = Math.min(...eligible.map(paceOf));
  const winner = eligible.find(candidate => paceOf(candidate) <= lowest + TIE_PACE)!;
  const rivals = eligible
    .filter(candidate => candidate !== winner)
    .map(candidate => `${paceText(candidate)}${paceOf(candidate) <= lowest + TIE_PACE ? " (a tie)" : ""}`);
  return { winner, why: `weekly pace ${times(paceOf(winner))}${rivals.length > 0 ? ` vs ${rivals.join(", ")}` : ""}${skipNotes}` };
}

export function chooseExecution(input: AutopilotInput): AutopilotChoice | null {
  const { settings, request, now } = input;
  if (!autopilotApplies(settings, request)) return null;

  const found = candidates(input);
  const { claude, all } = found;
  const { winner, why } = pick(found);
  const model = winner.model;

  const named = request.origin === "app" ? null : namedEffort(request.requested.reasoningLevel);
  const eligible = all.filter(candidate => candidate.skipped === null);
  const pressure = budgetPressure((eligible.length > 0 ? eligible : all).flatMap(candidate => candidate.standing.subPaces));
  const automatic = effortForPressure(settings.bands, pressure);
  const wanted = named ?? (request.parentThreadId === null ? automatic : capSubagentEffort(automatic));
  const level = clampEffort(model, wanted);
  const clamp = level === wanted ? "" : ` (${wanted} is not offered)`;
  const effort = named !== null
    ? `effort ${level}${clamp} as requested`
    : `effort ${level}${clamp}, ${describeBudget(pressure)}`;
  const savedResetBy = claude.standing.savedResetBy;
  return {
    providerId: model.providerId,
    model: model.model,
    reasoningLevel: level,
    reason: `${model.name}: ${why}; ${effort}${savedResetBy === undefined ? "" : `; Claude paced to use a saved reset by ${formatMoment(savedResetBy, now)}`}`,
  };
}

export interface RunningInput {
  usage: UsageReading | null;
  bands: EffortBands;
  hostId: string | null;
  now: number;
}

export interface RunningEffort {
  subscription: string;
  pace: number | null;
  budgetPressure: BudgetPressure;
  reasoningLevel: Effort | null;
}

function runningEffort(subscription: Subscription, { usage, bands, hostId, now }: RunningInput): RunningEffort {
  const parts = standingOf(subscription, usage, hostId, now).subPaces;
  const pressure = budgetPressure(parts);
  return {
    subscription: subscription.model.subscription,
    pace: weightedMean(parts),
    budgetPressure: pressure,
    reasoningLevel: pressure === null ? null : clampEffort(subscription.model, effortForPressure(bands, pressure)),
  };
}

export function runningEfforts(input: RunningInput): RunningEffort[] {
  return SUBSCRIPTIONS.map(subscription => runningEffort(subscription, input));
}

export function subagentKeepsModel(settings: Pick<AutopilotSettings, "enabled">, request: AutopilotRequest): boolean {
  const { providerId, model, reasoningLevel } = request.requested;
  return settings.enabled
    && request.origin !== "app"
    && request.parentThreadId !== null
    && providerId === SUBAGENT_PROVIDER
    && model !== null
    && reasoningLevel === null
    && subscriptionFor(providerId, model) !== undefined;
}

export function chooseSubagentEffort(input: RunningInput & { settings: AutopilotSettings; request: AutopilotRequest }): AutopilotChoice | null {
  const { providerId, model } = input.request.requested;
  if (!subagentKeepsModel(input.settings, input.request) || providerId === null || model === null) return null;
  const subscription = subscriptionFor(providerId, model)!;
  const { budgetPressure: pressure, reasoningLevel } = runningEffort(subscription, input);
  const level = capSubagentEffort(reasoningLevel ?? UNKNOWN_EFFORT);
  return { providerId, model, reasoningLevel: level, reason: `Subagent keeps ${model}; effort ${level}, ${subscription.model.subscription} ${describeBudget(pressure)}` };
}

export type RunningTurn = Pick<TurnReasoningLevelRequest, "providerId" | "model" | "reasoningLevel"> & { subagent?: boolean };

export function chooseTurnEffort(input: RunningInput & RunningTurn): TurnReasoningLevelChoice | null {
  const subscription = subscriptionFor(input.providerId, input.model);
  if (!subscription) return null;
  const { budgetPressure, reasoningLevel: automatic } = runningEffort(subscription, input);
  if (automatic === null) return null;
  const reasoningLevel = input.subagent ? capSubagentEffort(automatic) : automatic;
  if (reasoningLevel === input.reasoningLevel) return null;
  return { reasoningLevel, reason: `${subscription.model.subscription} ${describeBudget(budgetPressure)}: effort ${reasoningLevel}` };
}
