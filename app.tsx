import { Fragment, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import {
  definePluginApp,
  experimental_ProviderIcon as ProviderIcon,
  useRealtime,
} from "@get-bb/plugin-sdk/app";
import type { UsageAccount, UsageWindow } from "./server";
import { accountId, accountLocation, distinctAccountLabel, lastReadDescription, mergeAccounts, observationTime, signedOutLabel, staleUsageReason, usageIsStale } from "./lib/usage-accounts";
import { describePool, usagePools, type UsagePool } from "./lib/usage-pools";
import {
  formatReset,
  getStripHost,
  getUsageState,
  isOverlayOpen,
  refreshUsage,
  setStripHost,
  setOverlayOpen,
  subscribeStripHost,
  subscribeOverlay,
  subscribeUsage,
  toneColor,
  PLUGIN_ID,
  type UsageState,
} from "@/lib/usage-store";
import {
  describeRate,
  formatDuration,
  formatRatio,
  formatRunsOut,
  paceForWindows,
  savedResetLine,
  toneForUsed,
  type Pace,
} from "@/lib/pace";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { cn, safeStorage } from "@/lib/utils";
import { mountCardPace } from "@/lib/card-pace";
import { compactUsageRows, mostUsedWindow, type CompactUsageRow } from "@/lib/compact-usage";
import { usageForDisplay } from "@/lib/usage-scope";
import { BankedResetsBadge, BankedResetsSection } from "./banked-resets";
import { supportsBankedResets } from "./lib/banked-resets-contract";
import { BankedResetsProvider, useRefreshBankedResets, type BankedResetTarget } from "./hooks/use-banked-resets";

const REFRESH_MS = 5 * 60_000;
const CARD_SETTLE_MS = 300;

function mountUsageRefresh({ signal }: { signal: AbortSignal }) {
  let timer: number | null = null;
  const schedule = () => {
    if (timer !== null) window.clearTimeout(timer);
    timer = null;
    if (signal.aborted || document.visibilityState !== "visible") return;
    timer = window.setTimeout(() => {
      void refreshUsage({ signal });
      schedule();
    }, REFRESH_MS);
  };
  const onVisibility = () => {
    if (document.visibilityState === "visible") void refreshUsage({ signal });
    schedule();
  };
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("focus", onVisibility);
  schedule();

  return () => {
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("focus", onVisibility);
    if (timer !== null) window.clearTimeout(timer);
  };
}


function useUsage(): UsageState {
  const state = useSyncExternalStore(subscribeUsage, getUsageState);
  useRealtime("usage-changed", () => {
    void refreshUsage();
  });
  const display = usageForDisplay(state);
  if (!display.error || !display.data) return display;
  const accounts = (display.data.accounts ?? display.data.providers).map(account => ({ ...account, stale: true, message: display.error }));
  return { ...display, data: { ...display.data, accounts, providers: accounts } };
}

function useMinuteTick() {
  const [, tick] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => tick((n) => n + 1), 60_000);
    return () => window.clearInterval(id);
  }, []);
}

function useResetRefresh(rows: CompactUsageRow[], loading: boolean, now: number, active = true) {
  const refreshed = useRef(new Map<string, number>());
  useEffect(() => {
    const keys = new Set(rows.map(row => row.key));
    for (const key of refreshed.current.keys()) {
      if (!keys.has(key)) refreshed.current.delete(key);
    }
    if (!active || loading || document.visibilityState !== "visible") return;
    let due = false;
    for (const row of rows) {
      const at = row.countdown?.resetAtMs;
      if (at === undefined || at > now || refreshed.current.get(row.key) === at) continue;
      refreshed.current.set(row.key, at);
      due = true;
    }
    if (due) void refreshUsage({ force: true });
  }, [rows, loading, now, active]);
}


function ProviderMark({
  provider,
  className,
}: {
  provider: UsageAccount;
  className?: string;
}) {
  return (
    <ProviderIcon
      providerKind="agent"
      provider={{
        id: provider.id,
        logoUrl: provider.logoUrl,
        icon: provider.icon,
        strings: { iconTint: provider.iconTint },
      }}
      className={cn("size-3.5 shrink-0", className)}
      aria-hidden
    />
  );
}

function emptyUsageLabel(state: UsageState): string {
  const serverOnly = state.data?.serverOnly === true;
  if (state.error || state.data?.error || state.data?.providers.some(provider => provider.status !== "ok" && provider.status !== "not_installed")) {
    return serverOnly ? "Server usage unavailable" : "Usage unavailable";
  }
  if (state.loading) return "Loading usage…";
  return serverOnly ? "No usage limits on server" : "No usage limits";
}

export function UsageBar({ onOpen }: { onOpen: (target?: BankedResetTarget) => void }) {
  const state = useUsage();
  useMinuteTick();
  const now = Date.now();
  const rows = compactUsageRows(state, now);
  const pools = usagePools(rows.map(row => row.provider), state.data?.fetchedAt ?? "", now);
  const open = () => onOpen();
  const empty = emptyUsageLabel(state);
  return (
    <div
      data-bb-plugin={PLUGIN_ID}
      role="group"
      aria-label="BB usage limits"
      className="flex w-full min-w-0 flex-col gap-0.5 p-1 text-[11px] leading-none text-sidebar-foreground"
    >
      {rows.length === 0 ? (
        <button type="button" onClick={open} aria-haspopup="dialog" title={state.error ?? state.data?.error ?? undefined} className="truncate rounded px-1.5 py-1 text-left text-muted-foreground hover:bg-sidebar-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring">{empty}</button>
      ) : rows.map(({ key, provider, windows, status, notice, signedOut, countdown, title }, index) => (
        <Fragment key={key}>
        <div className="@container flex min-w-0 items-start">
          <button
            type="button"
            onClick={open}
            aria-label={`${title}\nOpen usage details.`}
            aria-haspopup="dialog"
            className="grid min-w-0 flex-1 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-0.5 gap-y-1 rounded px-0.5 py-1 text-left @[200px]:gap-x-1.5 @[200px]:px-1.5 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
            title={title}
          >
            <span className="flex min-w-0 items-center gap-1">
              <ProviderMark provider={provider} />
              {pools.some(pool => pool.providerId === provider.id) && distinctAccountLabel(provider) ? <span className="max-w-12 truncate font-medium">{distinctAccountLabel(provider)}</span> : null}
            </span>
            {status.glyph === "⌛" ? (
              <span aria-hidden="true" title={countdown?.detail} className="col-start-2 flex items-center gap-2 text-muted-foreground tabular-nums">
                <span style={{ color: toneColor("warning") }}><Icon name="Hourglass" className="size-2.5" aria-hidden /></span>
                <span>{countdown?.label}</span>
              </span>
            ) : windows.map(({ window, label, detail, pace, paceState, usageKnown }, index) => (
              <span
                key={index}
                aria-hidden="true"
                title={`${status.detail}\n${detail}`}
                className="col-start-2 flex min-w-0 flex-wrap items-baseline gap-x-0.5 gap-y-1 @[200px]:gap-x-1"
              >
                <span className="min-w-0 max-w-14 truncate text-muted-foreground">{label}</span>
                <span
                  className="shrink-0 font-semibold tabular-nums"
                  style={{ color: pace?.ratio == null ? "var(--muted-foreground)" : pace.tone === "ok" ? "var(--success, var(--primary, currentColor))" : toneColor(pace.tone) }}
                >{pace?.ratio == null ? paceState === "early" ? "too early" : "unknown" : <>{formatRatio(pace.ratio)} <span className="font-normal">pace</span></>}</span>
                <span className="shrink-0 text-muted-foreground tabular-nums"><span className="hidden @[200px]:inline">· </span>{usageKnown ? `${Math.round(window.usedPercent)}% used` : "usage unknown"}</span>
              </span>
            ))}
            {countdown && status.glyph !== "⌛" ? (
              <span aria-hidden="true" title={countdown.detail} className="col-start-2 tabular-nums" style={{ color: toneColor("critical") }}>
                ▲ {countdown.label}
              </span>
            ) : null}
            {notice && status.glyph !== "⌛" ? (
              <span aria-hidden="true" className="col-start-2" style={{ color: notice.tone === null ? "var(--muted-foreground)" : toneColor(notice.tone) }}>{notice.label}</span>
            ) : null}
            {signedOut ? (
              <span aria-hidden="true" className="col-start-2" style={{ color: toneColor("warning") }}>{signedOut}</span>
            ) : null}
          </button>
          {supportsBankedResets(provider.id) ? <BankedResetsBadge target={provider} onOpen={() => onOpen(provider)} className="min-h-5.5" /> : null}
        </div>
        {rows[index + 1]?.provider.id !== provider.id && pools.find(pool => pool.providerId === provider.id) ? (
          <PoolSummary pool={pools.find(pool => pool.providerId === provider.id)!} provider={provider} onOpen={open} />
        ) : null}
        </Fragment>
      ))}
    </div>
  );
}

function PoolSummary({ pool, provider, onOpen }: { pool: UsagePool; provider: UsageAccount; onOpen?: () => void }) {
  const description = describePool(pool);
  return onOpen ? (
    <button type="button" onClick={onOpen} aria-haspopup="dialog" aria-label={`${provider.displayName} pool: ${description}. Open pool details.`}
      title="Plan-weighted weekly estimates, not a pool run-out forecast. Unknown accounts are excluded from weighted numbers."
      className="flex min-w-0 items-start gap-1.5 rounded px-1.5 py-1 text-left text-muted-foreground hover:bg-sidebar-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring">
      <ProviderMark provider={provider} /><span aria-hidden="true">∑</span><span className="min-w-0 text-wrap leading-snug tabular-nums">{description}</span>
    </button>
  ) : <section aria-label={`${provider.displayName} pool`} className="border-b border-border pb-3 text-xs">
    <h3 className="font-medium">{provider.displayName} pool</h3>
    <p className="mt-1 tabular-nums">{description}</p>
    <p className="mt-1 text-[11px] text-muted-foreground">Weighted by each plan's weekly limit; Claude Pro is 1, Max 5, Ultra 10; Codex Plus is 1, Pro $100 10, Pro $200 20. No pool run-out forecast.</p>
  </section>;
}

function WindowRow({ window, pace, usageKnown }: { window: UsageWindow; pace: Pace | null; usageKnown: boolean }) {
  const tone = pace?.tone ?? toneForUsed(window.usedPercent);
  const reset = formatReset(window.announcedResetAt ?? window.resetsAt);
  const resetPassed = window.resetsAt !== null && Date.parse(window.resetsAt) <= Date.now();
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="truncate">{window.label}</span>
        <span className="shrink-0 text-muted-foreground tabular-nums">
          {resetPassed ? "reset passed" : reset ? `${window.announcedResetAt ? "reset expected within" : "resets in"} ${reset}` : ""}
        </span>
        <span
          className="w-10 shrink-0 text-right font-semibold tabular-nums"
          style={{ color: usageKnown ? toneColor(tone) : "var(--muted-foreground)" }}
        >
          {usageKnown ? `${Math.round(window.usedPercent)}%` : "—"}
        </span>
      </div>
      {usageKnown ? <div className="relative h-1.5 rounded-full bg-border">
        <div
          className="h-full rounded-full transition-[width]"
          style={{
            width: `${Math.max(0, Math.min(100, window.usedPercent))}%`,
            background: toneColor(tone),
          }}
        />
        {pace !== null ? (
          <div
            aria-hidden="true"
            title="Even pace: the share of the window that has passed"
            className="absolute -top-0.5 h-2.5 w-0.5 -translate-x-1/2 rounded-full bg-foreground/70"
            style={{ left: `${pace.elapsedFraction * 100}%` }}
          />
        ) : null}
      </div> : <p className="text-[11px] text-muted-foreground">Usage unknown.</p>}
      {pace !== null ? <PaceVerdict pace={pace} /> : null}
    </div>
  );
}

function PaceVerdict({ pace }: { pace: Pace }) {
  const runsOut = formatRunsOut(pace, Date.now(), undefined, true);
  if (pace.target === "saved-reset") {
    return (
      <div className="flex flex-col gap-0.5 text-[11px] text-muted-foreground tabular-nums">
        <span>{describeRate(pace)}</span>
        <span>{savedResetLine(pace, runsOut)}</span>
      </div>
    );
  }
  return (
    <div className="flex items-start justify-between gap-3 text-[11px] tabular-nums">
      <span className="min-w-0 text-muted-foreground">{describeRate(pace)}</span>
      {runsOut === null ? (
        pace.projectedPercent !== null ? <span className="shrink-0 text-muted-foreground">Lasts to reset</span> : null
      ) : (
        <span className="flex shrink-0 flex-col items-end text-right">
          <span className="font-semibold" style={{ color: toneColor(pace.tone) }}>
            {formatDuration(pace.lockoutMs)} without quota
          </span>
          <span className="text-muted-foreground">
            {runsOut === "now" ? "out now" : `runs out ${runsOut}`}
          </span>
        </span>
      )}
    </div>
  );
}

export function ProviderBlock({
  provider,
  showHost,
  showBankedResets,
  focusBankedResets,
  scopeHostId,
}: {
  provider: UsageAccount;
  showHost: boolean;
  showBankedResets: boolean;
  focusBankedResets: boolean;
  scopeHostId?: string | null;
}) {
  const reliable = provider.status === "ok" && !usageIsStale(provider, Date.now());
  const paces = reliable ? paceForWindows(provider.windows, observationTime(provider, "", Date.now())) : provider.windows.map(() => null);
  const location = accountLocation(provider, scopeHostId);
  const label = distinctAccountLabel(provider);
  const signedOutLine = signedOutLabel(provider);
  const signedOut = signedOutLine && `${signedOutLine[0]!.toUpperCase()}${signedOutLine.slice(1)}. ${provider.signedOutHosts.every(host => host.status === "expired") ? "Sign in again there to use this account on that machine." : "Sign in there to use this account on that machine."}`;
  const subtitle = [
    provider.planLabel,
    provider.accountEmail,
    showHost || scopeHostId !== undefined || provider.hosts.length > 1 ? location : null,
  ]
    .filter((part): part is string => typeof part === "string" && part !== "")
    .join(" · ");
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border bg-card p-3">
      <div className="flex items-center gap-2">
        <ProviderMark provider={provider} className="size-4" />
        <div className="flex min-w-0 flex-col">
          <span className="text-sm font-medium">{provider.displayName}{label ? ` · ${label}` : ""}</span>
          {subtitle ? (
            <span className="truncate text-[11px] text-muted-foreground">
              {subtitle}
            </span>
          ) : null}
        </div>
      </div>
      <p className="text-[11px] text-muted-foreground">Available on: {location} · via {[...new Set(provider.sources.map(source => source.label))].join(", ")}
        {` · ${lastReadDescription(provider)}`}</p>
      {!reliable && usageIsStale(provider, Date.now()) ? <p role="status" className="text-xs text-muted-foreground">Usage unknown. {staleUsageReason(provider)}</p> : provider.message ? <p role="status" className="text-xs text-muted-foreground">{provider.message}</p> : null}
      {provider.status === "ok" ? (
        provider.windows.length === 0 ? (
          <p className="text-xs text-muted-foreground">No limit windows reported.</p>
        ) : (
          provider.windows.map((window, index) => (
            <WindowRow key={window.label} window={window} pace={paces[index]!} usageKnown={reliable} />
          ))
        )
      ) : (
        <p className="text-xs text-muted-foreground">
          {provider.status === "not_installed"
            ? "CLI not installed on this host."
            : provider.status === "unauthenticated"
              ? "Not signed in. Sign in, then refresh."
              : provider.status === "expired"
                ? "Session expired. Sign in again, then refresh."
                : (provider.message ?? "Usage could not be loaded.")}
        </p>
      )}
      {signedOut ? <p role="status" className="text-xs" style={{ color: toneColor("warning") }}>{signedOut}</p> : null}
      {showBankedResets && supportsBankedResets(provider.id) ? <BankedResetsSection {...provider} focus={focusBankedResets} /> : null}
    </div>
  );
}

function UsageDialog({ bankedTarget }: { bankedTarget: BankedResetTarget | null }) {
  const open = useSyncExternalStore(subscribeOverlay, isOverlayOpen);
  const refreshBankedResets = useRefreshBankedResets();
  const state = useUsage();
  useMinuteTick();
  const providers = mergeAccounts(state.data?.accounts ?? state.data?.providers ?? []);
  const pools = usagePools(providers, state.data?.fetchedAt ?? "");
  const hostCount = new Set(providers.flatMap(provider => provider.hosts.map(host => host.id))).size;
  return (
    <Dialog open={open} onOpenChange={setOverlayOpen}>
      <DialogContent className="max-w-md gap-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
        <DialogHeader className="flex-row items-center justify-between gap-2 space-y-0 pr-6">
          <DialogTitle className="shrink-0 text-sm">Usage Pace</DialogTitle>
          <div className="flex min-w-0 items-center gap-1">
            <DialogDescription
              className="truncate text-[11px]"
              title={state.data ? `${state.data.serverOnly ? "Server machine · " : ""}Updated ${new Date(state.data.fetchedAt).toLocaleString()}` : undefined}
            >
              {state.data
                ? `${state.data.serverOnly ? "Server · " : "Updated "}${new Date(state.data.fetchedAt).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`
                : "Loading usage…"}
            </DialogDescription>
            <Button
              variant="ghost"
              size="icon"
              className="size-7 shrink-0"
              aria-label="Refresh usage"
              disabled={state.loading}
              onClick={() => {
                refreshBankedResets();
                void refreshUsage({ force: true });
              }}
            >
              <Icon
                name="ArrowReloadHorizontal"
                className={state.loading ? "size-4 animate-spin" : "size-4"}
              />
            </Button>
          </div>
        </DialogHeader>
        <div className="flex max-h-[60vh] flex-col gap-3 overflow-y-auto">
          {providers.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {state.error ?? state.data?.error ?? (state.loading ? "Loading…" : state.data?.serverOnly ? "No providers with usage reporting on the server." : "No providers with usage reporting.")}
            </p>
          ) : (
            providers.map((provider, index) => (
              <Fragment key={`${accountId(provider)}/${index}`}>
              {providers[index - 1]?.id !== provider.id && pools.find(pool => pool.providerId === provider.id) ? <PoolSummary pool={pools.find(pool => pool.providerId === provider.id)!} provider={provider} /> : null}
              <ProviderBlock
                provider={provider}
                showHost={hostCount > 1}
                scopeHostId={state.data?.serverOnly ? state.data.serverHostId ?? null : undefined}
                showBankedResets={open}
                focusBankedResets={bankedTarget?.id === provider.id && bankedTarget.accountKey === provider.accountKey}
              />
              </Fragment>
            ))
          )}
          {state.error !== null && providers.length > 0 ? (
            <p role="status" className="text-[11px] text-muted-foreground">
              Showing the last update. {state.error}
            </p>
          ) : null}
          {state.data?.error && providers.length > 0 ? (
            <p role="status" className="text-[11px] text-muted-foreground">
              {state.data.error}
            </p>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function UsageStrip() {
  const state = useUsage();
  useMinuteTick();
  const [expanded, setExpanded] = useState(false);
  const [settling, setSettling] = useState(false);
  const detailsId = useId();
  useEffect(() => {
    if (!settling) return;
    const id = window.setTimeout(() => setSettling(false), CARD_SETTLE_MS);
    return () => window.clearTimeout(id);
  }, [settling]);
  if (state.data?.showStrip === false) return null;
  const rows = compactUsageRows(state, Date.now());
  const top = mostUsedWindow(rows);
  const unavailable = rows.length > 0 ? "Usage unknown" : state.data === null && !state.error ? "Loading usage…" : emptyUsageLabel(state);
  const percent = top ? `${Math.round(top.usedPercent)}%` : null;
  const account = top ? [top.provider.displayName, distinctAccountLabel(top.provider)].filter(Boolean).join(" · ") : null;
  return (
    <div
      data-bb-plugin={PLUGIN_ID}
      onClick={event => {
        if (!settling && event.target !== event.currentTarget) return;
        setExpanded(false);
        setSettling(false);
      }}
      className="@container flex min-w-0 flex-col text-xs text-sidebar-foreground"
    >
      <div id={detailsId}>
        {expanded ? <div ref={setStripHost} className={cn("max-h-[min(17rem,calc(50svh-3rem))] min-w-0 overflow-y-auto border-b border-sidebar-border", settling && "pointer-events-none")} /> : null}
      </div>
      <button
        type="button"
        onClick={() => {
          setExpanded(!expanded);
          setSettling(!expanded);
        }}
        aria-expanded={expanded}
        aria-controls={detailsId}
        title={top ? `${account}: ${percent} of the ${top.period} quota used, the highest current reading.` : undefined}
        className="flex min-h-9 w-full min-w-0 items-center gap-1 px-1.5 py-1.5 text-left hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring pointer-coarse:min-h-11"
      >
        <Icon name="Zap" className="hidden size-3.5 shrink-0 @[24em]:block" aria-hidden />
        <span className="flex min-w-0 flex-1 flex-wrap justify-between gap-x-1.5">
          <span>Usage pace</span>{" "}
          <span
            className="flex min-w-0 flex-wrap gap-x-1 tabular-nums wrap-anywhere"
            style={{ color: top?.warns ? toneColor("warning") : "var(--muted-foreground)" }}
          >
            {top ? (
              <>
                <span>{top.provider.displayName}</span>{" "}
                <span>{percent} {top.period}</span>
              </>
            ) : <span>{unavailable}</span>}
          </span>
        </span>
        <Icon name="ChevronDown" className={cn("size-3.5 shrink-0 text-muted-foreground", !expanded && "rotate-180")} aria-hidden />
      </button>
    </div>
  );
}

export function UsageOverlay() {
  const host = useSyncExternalStore(subscribeStripHost, getStripHost);
  const state = useUsage();
  const showStrip = state.data?.showStrip === true;
  const open = useSyncExternalStore(subscribeOverlay, isOverlayOpen);
  useMinuteTick();
  useResetRefresh(compactUsageRows(state, Date.now()), state.loading, Date.now(), showStrip);
  useEffect(() => {
    const controller = new AbortController();
    void refreshUsage({ signal: controller.signal });
    return () => controller.abort();
  }, []);
  useEffect(() => {
    if (!showStrip) return;
    const controller = new AbortController();
    const cleanup = mountUsageRefresh({ signal: controller.signal });
    return () => { controller.abort(); cleanup(); };
  }, [showStrip]);
  const [bankedTarget, setBankedTarget] = useState<BankedResetTarget | null>(null);
  const openDetails = (target?: BankedResetTarget) => {
    setBankedTarget(target ?? null);
    setOverlayOpen(true);
  };
  return (
    <BankedResetsProvider providers={state.data?.accounts ?? state.data?.providers ?? []} scopeHostId={state.data?.serverOnly ? state.data.serverHostId ?? null : undefined} active={(showStrip && host !== null) || open}>
      {host === null || (state.data !== null && !showStrip)
        ? null
        : createPortal(<UsageBar onOpen={openDetails} />, host)}
      <UsageDialog bankedTarget={bankedTarget} />
    </BankedResetsProvider>
  );
}

const SHOW_STRIP_KEY = "usage-pace:show-strip";

async function readShowStrip(): Promise<boolean | null> {
  try {
    const response = await fetch(`/api/v1/plugins/${PLUGIN_ID}/settings`, { signal: AbortSignal.timeout(5_000) });
    const body: unknown = await response.json();
    if (!response.ok || typeof body !== "object" || body === null || Reflect.get(body, "ok") !== true) return null;
    const values: unknown = Reflect.get(body, "values");
    return typeof values === "object" && values !== null && Reflect.get(values, "showStrip") === true;
  } catch {
    return null;
  }
}

async function stripEnabledAtStartup(): Promise<boolean> {
  const storage = safeStorage();
  const showStrip = await readShowStrip();
  if (showStrip === null) return storage?.getItem(SHOW_STRIP_KEY) === "true";
  try {
    storage?.setItem(SHOW_STRIP_KEY, String(showStrip));
  } catch {}
  return showStrip;
}

const showStripAtStartup = await stripEnabledAtStartup();

export default definePluginApp((app) => {
  app.slots.experimental_appOverlay({ id: "usage", component: UsageOverlay });
  if (showStripAtStartup) {
    const strip = app.experimental_sidebarFooter.register({
      kind: "disclosure", id: "usage-strip", label: "Usage Pace", icon: "ChartLine", component: UsageStrip,
    });
    strip.open();
  }
  app.contentScripts.register({ id: "card-pace", mount: mountCardPace });
});
