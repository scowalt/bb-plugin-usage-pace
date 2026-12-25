import type { BbPluginApi } from "@get-bb/plugin-sdk";

export interface TurnReasoningLevelRequest {
  threadId: string;
  projectId: string;
  hostId: string | null;
  providerId: string;
  model: string;
  reasoningLevel: string;
  source: "explicit" | "chooser" | (string & {}) | null;
}

export interface TurnReasoningLevelChoice {
  reasoningLevel: string;
  reason: string;
}

export type TurnReasoningLevelChooser = (
  request: TurnReasoningLevelRequest,
  context: { signal: AbortSignal },
) => TurnReasoningLevelChoice | null | Promise<TurnReasoningLevelChoice | null>;

interface ChooserApi {
  experimental_chooseTurnReasoningLevel(chooser: TurnReasoningLevelChooser): void;
}

export function hasTurnEffortSeam(bb: Pick<BbPluginApi, "providers">): boolean {
  return typeof (bb.providers as Partial<ChooserApi>).experimental_chooseTurnReasoningLevel === "function";
}

export function registerTurnEffortChooser(bb: Pick<BbPluginApi, "providers">, chooser: TurnReasoningLevelChooser): void {
  (bb.providers as unknown as ChooserApi).experimental_chooseTurnReasoningLevel(chooser);
}
