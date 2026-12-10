
import {
  createBridgeIo,
  experimental_defineProviderBridge,
  type ProviderBridgeEntry,
} from "@get-bb/plugin-sdk/provider-bridge";
import { experimental_acpProviderBridge } from "@get-bb/plugin-sdk/provider-bridge/acp";

import { ANTIGRAVITY_PROVIDER_ID } from "./lib/antigravity-provider";
import { readAntigravityHealth } from "./lib/antigravity-health";
import { GROK_PROVIDER_ID } from "./lib/grok-provider";
import { readGrokHealth, readGrokUsage } from "./lib/grok-usage";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { bankedResetsHostContract } from "./lib/banked-resets-host-contract";
import type { ResetProviderId } from "./lib/banked-resets-contract";
import { createBankedResetsReader } from "./lib/banked-resets";
import { createClaudeLimitResetsReader } from "./lib/claude-limit-resets";
import { createClaudeUsageReader, createCodexUsageReader, type HostUsage } from "./lib/subscription-usage";

const readBankedResets = createBankedResetsReader();
const readClaudeLimitResets = createClaudeLimitResetsReader();
const readClaudeUsage = createClaudeUsageReader();
const readCodexUsage = createCodexUsageReader();
const USAGE_READERS: Record<ResetProviderId, (signal: AbortSignal) => Promise<HostUsage>> = {
  "claude-code": readClaudeUsage,
  codex: readCodexUsage,
};
export default experimental_defineHostEntry({
  contract: bankedResetsHostContract,
  handlers: {
    readBankedResets: (input, context) => input.providerId === "claude-code"
      ? readClaudeLimitResets(input.force, context.signal)
      : readBankedResets(input.force, context.signal),
    readUsage: (input, context) => USAGE_READERS[input.providerId](context.signal),
  },
});

const { sendResult, sendError } = createBridgeIo();
const INVALID_PARAMS = -32602;

type MaintenanceReaders = ReadonlyMap<string, (providerOptions: unknown) => Promise<unknown>>;

const MAINTENANCE_READERS = new Map<string, MaintenanceReaders>([
  ["provider/health", new Map([
    [GROK_PROVIDER_ID, readGrokHealth],
    [ANTIGRAVITY_PROVIDER_ID, readAntigravityHealth],
  ])],
  ["provider/usage", new Map([[GROK_PROVIDER_ID, readGrokUsage]])],
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function handleLine(line: string): void {
  const trimmed = line.trim();
  if (trimmed === "") return;

  let message: unknown;
  try {
    message = JSON.parse(trimmed);
  } catch {
    return;
  }

  const readers = isRecord(message) && typeof message.method === "string"
    ? MAINTENANCE_READERS.get(message.method)
    : undefined;
  if (!isRecord(message) || readers === undefined || message.id === undefined) {
    experimental_acpProviderBridge.handleLine(line);
    return;
  }

  void handleMaintenanceRequest(readers, message).catch((error: unknown) => {
    sendError(
      message.id as string | number,
      -32603,
      error instanceof Error ? error.message : "Provider maintenance request failed",
    );
  });
}

async function handleMaintenanceRequest(readers: MaintenanceReaders, message: Record<string, unknown>): Promise<void> {
  const id = message.id as string | number;
  const params = isRecord(message.params) ? message.params : {};
  const read = typeof params.providerId === "string" ? readers.get(params.providerId) : undefined;
  if (read === undefined) {
    sendError(id, INVALID_PARAMS, `No ${String(message.method)} reader is registered for provider "${String(params.providerId)}".`);
    return;
  }
  sendResult(id, await read(params.providerOptions));
}

export const experimental_providerBridge: ProviderBridgeEntry = experimental_defineProviderBridge({
  handleLine,
  start: (context) => experimental_acpProviderBridge.start?.(context),
  onClose: () => experimental_acpProviderBridge.onClose?.(),
  onSigterm: () => experimental_acpProviderBridge.onSigterm?.(),
  onSigint: () => experimental_acpProviderBridge.onSigint?.(),
});
