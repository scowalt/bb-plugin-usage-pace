import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

const state = process.env.STATE_DIRECTORY || join(homedir(), ".local/state/usage-pace-alerts");
const recent = 30 * 60_000;

async function load(name) {
  return readFile(join(state, name), "utf8").catch(error => {
    if (error.code !== "ENOENT") throw error;
    return "";
  });
}

async function save(name, value) {
  const path = join(state, name);
  await mkdir(state, { recursive: true });
  await writeFile(`${path}.new`, value);
  await rename(`${path}.new`, path);
}

async function readReport() {
  const read = () => JSON.parse(execFileSync("bb", ["usage-pace", "announcements", "--json"], { encoding: "utf8" }));
  let report = read();
  for (const giveUpAt = Date.now() + 40_000; report.state !== "disabled" && !report.lastCheck && Date.now() < giveUpAt;) {
    await sleep(1_000);
    report = read();
  }
  if (report.state === "disabled") return { state: "disabled", notice: null };
  if (!["watching", "scheduled"].includes(report.state) || !(Date.parse(report.lastCheck) > Date.now() - recent)) {
    throw new Error("Codex reset feed is unavailable or stale");
  }
  const { notice } = report;
  if (notice && (!(Date.parse(notice.expectedAt) > Date.now()) || !/^https:\/\/x\.com\/thsottiaux\/status\/\d+$/u.test(notice.sourceUrl))) {
    throw new Error("Invalid reset deadline or source");
  }
  return report;
}

async function notifyDeadline(notice) {
  const previous = await load("notice");
  const deadline = Date.parse(notice?.expectedAt);
  const key = notice ? `codex-reset:${deadline}` : "";
  if (key === previous) return;
  if (key) {
    const when = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(deadline);
    execFileSync("alert", ["raise", "--key", key, "--sev", "P2", "--title", `Codex reset expected by ${when}`, "--action", "Check Usage Pace before scheduling more work. The reset may arrive early.", "--url", notice.sourceUrl]);
  }
  if (previous) execFileSync("alert", ["clear", "--key", previous]);
  await save("notice", key);
}

async function latestPost() {
  const response = await fetch("https://tokenusage.dev/api/resets", {
    headers: { "User-Agent": "UsagePace/1.0 (+https://github.com/scowalt/bb-plugin-usage-pace)", Accept: "application/json" },
    signal: AbortSignal.timeout(10_000), redirect: "error",
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const { resets } = await response.json();
  if (!Array.isArray(resets)) throw new Error("Missing resets");
  const now = Date.now();
  let latest = null;
  for (const post of resets) {
    if (!["automatic", "both"].includes(post?.resetType) || typeof post.postId !== "string" || !/^\d{19}$/u.test(post.postId)
      || post.url !== `https://x.com/i/status/${post.postId}` || typeof post.postedAt !== "string") continue;
    const posted = Date.parse(post.postedAt);
    if (posted > now - recent && posted <= now && (!latest || post.postId > latest.postId)) {
      latest = { postId: post.postId, url: post.url, expires: posted + recent };
    }
  }
  return latest;
}

async function notifyPost(report) {
  const disabled = report?.state === "disabled";
  const verified = report?.notice?.sourceUrl.split("/").at(-1) ?? "";
  const previous = JSON.parse(await load("post") || "{}");
  const post = disabled ? null : await latestPost().catch(error => console.warn("Tokenusage unavailable:", error.message));
  const seen = previous.postId || "";
  const key = id => `codex-reset-post:${id}`;
  const newest = verified > seen ? verified : seen;
  const raise = post && post.postId > newest;
  if (raise) {
    execFileSync("alert", ["raise", "--key", key(post.postId), "--sev", "P2", "--title", "Unverified Codex automatic reset post",
      "--action", "Check the post and your usage. The reset may have already happened. This alert does not change pacing.", "--url", post.url]);
  } else if ((post === undefined || post?.postId === seen) && verified < seen && previous.expires > Date.now()) {
    return;
  }
  if (previous.expires) execFileSync("alert", ["clear", "--key", key(seen)]);
  if (raise || newest !== seen || previous.expires) {
    await save("post", JSON.stringify(raise ? { postId: post.postId, expires: post.expires } : { postId: newest }));
  }
}

const report = await readReport().catch(async error => {
  await notifyPost();
  throw error;
});
await notifyDeadline(report.notice);
await notifyPost(report);
