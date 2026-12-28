import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

const state = process.env.STATE_DIRECTORY || join(homedir(), ".local/state/usage-pace-alerts");
const path = join(state, "notice");
const previous = await readFile(path, "utf8").catch(error => {
  if (error.code !== "ENOENT") throw error;
  return "";
});
const read = () => JSON.parse(execFileSync("bb", ["usage-pace", "announcements", "--json"], { encoding: "utf8" }));
let report = read();
for (const giveUpAt = Date.now() + 40_000; report.state !== "disabled" && !report.lastCheck && Date.now() < giveUpAt;) {
  await sleep(1_000);
  report = read();
}
const { state: status, notice, lastCheck } = report;
if (!["watching", "scheduled", "disabled"].includes(status) || (status !== "disabled" && !(Date.parse(lastCheck) > Date.now() - 30 * 60_000))) {
  throw new Error("Codex reset feed is unavailable or stale");
}
const deadline = Date.parse(notice?.expectedAt);
const key = notice ? `codex-reset:${deadline}` : "";
if (notice && (!(deadline > Date.now()) || !/^https:\/\/x\.com\/thsottiaux\/status\/\d+$/u.test(notice.sourceUrl))) {
  throw new Error("Invalid reset deadline or source");
}
if (key !== previous) {
  if (key) {
    const when = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(deadline);
    execFileSync("alert", ["raise", "--key", key, "--sev", "P2", "--title", `Codex reset expected by ${when}`, "--action", "Check Usage Pace before scheduling more work. The reset may arrive early.", "--url", notice.sourceUrl]);
  }
  if (previous) execFileSync("alert", ["clear", "--key", previous]);
  await mkdir(state, { recursive: true });
  await writeFile(`${path}.new`, key);
  await rename(`${path}.new`, path);
}
