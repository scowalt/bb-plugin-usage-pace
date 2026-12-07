import type { BankedResets } from "./banked-resets-contract";
import { isWeeklyWindow, type UsageAccount, type UsageWindow } from "./usage-accounts";

const CLAUDE_METERS: Record<string, (window: UsageWindow) => boolean> = {
  seven_day: window => window.model == null && isWeeklyWindow(window),
};

export function withSavedResetDeadlines(account: UsageAccount, resets: BankedResets, now: number): UsageAccount {
  if (resets.status !== "ok" || resets.accountKey == null || resets.accountKey !== account.accountKey) return account;
  const windows = account.windows.map(window => {
    const expiries = resets.credits.flatMap(credit => {
      const at = Date.parse(credit.expiresAt ?? "");
      const clears = credit.clears?.some(meter => CLAUDE_METERS[meter]?.(window) === true) ?? false;
      return clears && at > now ? [at] : [];
    });
    return expiries.length === 0 ? window : { ...window, savedResetExpiresAt: new Date(Math.min(...expiries)).toISOString() };
  });
  return { ...account, windows };
}
