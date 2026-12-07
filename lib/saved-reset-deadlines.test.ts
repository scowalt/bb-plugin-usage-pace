import { describe, expect, it } from "vitest";
import { makeAccount } from "../tests/usage-fixtures";
import type { BankedResets } from "./banked-resets-contract";
import { withSavedResetDeadlines } from "./saved-reset-deadlines";

const now = Date.parse("2026-12-07T23:00:00Z");
const account = makeAccount({
  accountKey: "anthropic:account:a",
  windows: [
    { label: "Weekly limit", kind: "weekly", weekly: true, model: null, usedPercent: 44, resetsAt: "2026-12-12T01:00:00Z" },
    { label: "Fable", kind: "weekly", weekly: true, model: "Fable", usedPercent: 2, resetsAt: "2026-12-12T01:00:00Z" },
  ],
});
const credit = (id: string, expiresAt: string, clears: string[]) => ({ id, title: id, remaining: 1, expiresAt, supported: null, clears, usableNow: true });
const resets: BankedResets = {
  status: "ok", accountEmail: "a@example.test", accountKey: "anthropic:account:a", fetchedAt: null, availableCount: 3, message: null,
  credits: [
    credit("full", "2026-12-10T22:00:00Z", ["seven_day", "seven_day_overage_included"]),
    credit("later", "2027-03-09T07:59:00Z", ["seven_day"]),
    credit("fable", "2026-12-09T00:00:00Z", ["seven_day_overage_included"]),
  ],
};

describe("withSavedResetDeadlines", () => {
  it("marks the shared weekly window with the earliest saved reset that clears it", () => {
    const [shared, fable] = withSavedResetDeadlines(account, resets, now).windows;
    expect(shared!.savedResetExpiresAt).toBe("2026-12-10T22:00:00.000Z");
    expect(fable!.savedResetExpiresAt).toBeUndefined();
  });

  it("leaves another account's windows alone", () => {
    expect(withSavedResetDeadlines(account, { ...resets, accountKey: "anthropic:account:b" }, now)).toBe(account);
  });

  it("ignores a saved reset that already expired", () => {
    const [shared] = withSavedResetDeadlines(account, resets, Date.parse("2026-12-11T00:00:00Z")).windows;
    expect(shared!.savedResetExpiresAt).toBe("2027-03-09T07:59:00.000Z");
  });
});
