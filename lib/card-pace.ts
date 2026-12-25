import { describeDelta, paceForWindows, type Pace, type PaceInput } from "./pace";
import type { UsageAccount } from "./usage-accounts";
import { safeStorage } from "./utils";

const HEADER_SELECTOR = "[data-provider-usage-header]";
const TICK_ATTR = "data-usage-pace-tick";
const BAND_ATTR = "data-usage-pace-band";
const DETAIL_ATTR = "data-usage-pace-detail";
const TITLE_ATTR = "data-usage-pace-title";
const HOVER_QUERY = "(hover: hover) and (pointer: fine)";
const HIDDEN_ATTR = "data-usage-pace-hidden";
const SETTINGS_RPC_URL = "/api/v1/plugins/usage-pace/rpc/getCardSettings";
const OWN_USAGE_RPC_URL = "/api/v1/plugins/usage-pace/rpc/getUsage";
const FAILED_ATTR = "data-usage-pace-failed";
const FAILURE_ATTR = "data-usage-pace-failure";
const DISMISS_ATTR = "data-usage-pace-dismiss";
const DISMISSED_ATTR = "data-usage-pace-dismissed";
const OTHER_TAB_ATTR = "data-usage-pace-other-tab";
const FAILED_TAB_ATTR = "data-usage-pace-failed-tab";
const DISMISSED_KEY = "usage-pace:dismissed-failure";
const FAILURE_MESSAGE = /couldn.t (?:load usage|refresh(?: usage|\.\s*showing last update))/iu;
const STYLE_ID = "usage-pace-card-style";
const MACHINE_PREFIX = "Usage machine: ";
const CARD_RPC_URL = "/api/v1/plugins/bb--provider-usage/rpc/getUsage";
const CARD_MAX_AGE_MS = 5 * 60_000;
const REFETCH_MS = 60_000;

const STYLE = `
[role="tab"][${HIDDEN_ATTR}] {
  display: none !important;
}
[role="status"][${FAILED_ATTR}] {
  position: relative;
  flex-wrap: wrap;
  row-gap: 0.25rem;
  padding-right: 1.75rem;
}
[role="status"][${DISMISSED_ATTR}],
[role="status"][${OTHER_TAB_ATTR}] {
  display: none !important;
}
[role="tab"][${FAILED_TAB_ATTR}]::after {
  content: "";
  position: absolute;
  right: 0.25rem;
  bottom: 0.45rem;
  width: 0.375rem;
  height: 0.375rem;
  border-radius: 9999px;
  background: var(--destructive, #dc2626);
  box-shadow: 0 0 0 2px var(--sidebar, #fff);
  pointer-events: none;
}
[${FAILURE_ATTR}] {
  flex-basis: 100%;
  padding-left: 1.25rem;
  white-space: pre-line;
}
[${DISMISS_ATTR}] {
  position: absolute;
  top: 0.3rem;
  right: 0.3rem;
  width: 1.25rem;
  height: 1.25rem;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 0.25rem;
  font-size: 0.9rem;
  line-height: 1;
  color: inherit;
  opacity: 0.7;
  cursor: pointer;
}
[${DISMISS_ATTR}]:hover {
  opacity: 1;
  background: var(--sidebar-accent, rgb(0 0 0 / 0.06));
}
[${TICK_ATTR}] {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 2px;
  margin-left: -1px;
  border-radius: 1px;
  background: var(--sidebar-foreground, currentColor);
  /* An edge in the card colour keeps the tick visible on the fill too. */
  box-shadow: 0 0 0 1px var(--sidebar, #fff);
  pointer-events: none;
}
[${BAND_ATTR}] {
  position: absolute;
  top: 0;
  bottom: 0;
  pointer-events: none;
}
[${BAND_ATTR}="ahead"] {
  background: var(--destructive, #dc2626);
}
[${BAND_ATTR}="under"] {
  background: var(--sidebar-foreground, currentColor);
  opacity: 0.15;
}
/* bb's expanded line ("Resets in 3 hr 26 min") repeats the reset time the
   row already shows. Hide it while the delta is in the row. */
button:has(> [${DETAIL_ATTR}]) > :not(:first-child):not([${DETAIL_ATTR}]) {
  display: none;
}
[${DETAIL_ATTR}] {
  grid-column: 1 / -1;
  text-align: right;
  white-space: pre-line;
  line-height: 1.35;
  padding-top: 1px;
}
`;

export interface CardProvider {
  machine: string;
  machineId?: string;
  provider: string;
  providerId?: string;
  accountLabel?: string | null;
  accountEmail?: string | null;
  windows: PaceInput[];
}

export function parseCardUsage(body: unknown): CardProvider[] {
  const out: CardProvider[] = [];
  const result = (body as { ok?: boolean; result?: unknown } | null)?.result;
  const machines = (result as { machines?: unknown } | undefined)?.machines;
  if (!Array.isArray(machines)) return out;
  for (const machine of machines) {
    if (typeof machine?.displayName !== "string" || !Array.isArray(machine.providers)) continue;
    for (const provider of machine.providers) {
      const usage = provider?.usage;
      if (typeof provider?.displayName !== "string" || usage?.status !== "ok") continue;
      if (!Array.isArray(usage.windows)) continue;
      out.push({
        machine: machine.displayName,
        machineId: typeof machine.id === "string" ? machine.id : undefined,
        provider: provider.displayName,
        providerId: typeof provider.providerId === "string" ? provider.providerId : undefined,
        accountLabel: typeof provider.accountLabel === "string" ? provider.accountLabel : null,
        accountEmail: typeof usage.accountEmail === "string" ? usage.accountEmail : null,
        windows: usage.windows.filter(
          (window: unknown): window is PaceInput =>
            typeof (window as PaceInput)?.label === "string" &&
            typeof (window as PaceInput)?.usedPercent === "number",
        ),
      });
    }
  }
  return out;
}

export function withSavedResets(providers: readonly CardProvider[], body: unknown): CardProvider[] {
  const accounts = (body as { result?: { accounts?: unknown } } | null)?.result?.accounts;
  if (!Array.isArray(accounts)) return [...providers];
  return providers.map(provider => {
    const account = (accounts as UsageAccount[]).find(candidate =>
      candidate.id === provider.providerId
      && candidate.accountEmail != null && candidate.accountEmail === provider.accountEmail
      && candidate.windows.some(window => window.savedResetExpiresAt != null || window.announcedResetAt != null));
    if (account === undefined) return provider;
    return {
      ...provider,
      windows: provider.windows.map(window => {
        const match = account.windows.find(candidate => candidate.label === window.label);
        const sameWeek = Math.abs(Date.parse(match?.resetsAt ?? "") - Date.parse(window.resetsAt ?? "")) < 60_000;
        return {
          ...window,
          savedResetExpiresAt: match?.savedResetExpiresAt ?? null,
          ...(sameWeek && match?.announcedResetAt ? { announcedResetAt: match.announcedResetAt } : {}),
        };
      }),
    };
  });
}

export function parseCardSettings(body: unknown): string[] {
  const list = (body as { result?: { hiddenProviders?: unknown } } | null)?.result?.hiddenProviders;
  return Array.isArray(list)
    ? list.filter((name): name is string => typeof name === "string").map((name) => name.toLowerCase())
    : [];
}

export function cardUsageRequest(body: unknown, tabs: string[]) {
  const result = (body as { result?: { accounts?: unknown; providers?: unknown } } | null)?.result;
  const accounts = result?.accounts ?? result?.providers;
  const ids = new Map<string, string>([["Claude Code", "claude-code"], ["Codex", "codex"], ["Grok Build (usage)", "usage-pace-grok"]]);
  if (Array.isArray(accounts)) for (const account of accounts) {
    if (typeof account?.id === "string" && typeof account.displayName === "string") ids.set(account.displayName, account.id);
  }
  const providerIds = tabs.length ? tabs.flatMap(tab => ids.has(tab) ? [ids.get(tab)!] : []) : [...ids.values()];
  return { force: false, machineIds: null, providerIds: [...new Set(providerIds)], maxAgeMs: CARD_MAX_AGE_MS };
}

export interface RowMatch {
  pace: Pace;
  usedPercent: number;
}

export function matchRow(
  providers: readonly CardProvider[],
  provider: string | null,
  machine: string | null,
  ariaLabel: string,
  now = Date.now(),
  account: string | null = null,
): RowMatch | null {
  const candidates = providers.filter(candidate => {
    if (provider !== null && candidate.provider !== provider && candidate.providerId !== provider) return false;
    if (machine !== null && candidate.machine !== machine && candidate.machineId !== machine) return false;
    const title = candidate.accountLabel ?? candidate.accountEmail ?? candidate.provider;
    return account === null || account === title || account === `${candidate.provider} ${title}`;
  });
  if (candidates.length !== 1) return null;
  for (const candidate of candidates) {
    const index = candidate.windows.findIndex((window) =>
      ariaLabel.startsWith(`${window.label}: `),
    );
    if (index === -1) continue;
    const shown = /: (\d+(?:\.\d+)?)% used/u.exec(ariaLabel);
    const windows = candidate.windows.map((window, j) =>
      j === index && shown ? { ...window, usedPercent: Number(shown[1]) } : window,
    );
    const pace = paceForWindows(windows, now)[index];
    if (pace == null) return null;
    return { pace, usedPercent: windows[index]!.usedPercent };
  }
  return null;
}

function setText(element: HTMLElement, text: string) {
  if (element.textContent !== text) element.textContent = text;
}

function holdTitle(row: HTMLElement) {
  const title = row.getAttribute("title");
  if (title === null) return;
  row.setAttribute(TITLE_ATTR, title);
  row.removeAttribute("title");
}

function restoreTitle(row: HTMLElement) {
  const title = row.getAttribute(TITLE_ATTR);
  if (title === null) return;
  row.removeAttribute(TITLE_ATTR);
  if (!row.hasAttribute("title")) row.setAttribute("title", title);
}

function decorateRow(
  row: HTMLElement,
  match: RowMatch | null,
  now: number,
  hovered: boolean,
): boolean {
  const grid = row.firstElementChild;
  const bar = grid?.children.item(1);
  let band = bar?.querySelector<HTMLElement>(`[${BAND_ATTR}]`) ?? null;
  let tick = bar?.querySelector<HTMLElement>(`[${TICK_ATTR}]`) ?? null;
  let detail = row.querySelector<HTMLElement>(`:scope > [${DETAIL_ATTR}]`);

  if (match === null || !(bar instanceof HTMLElement)) {
    band?.remove();
    tick?.remove();
    detail?.remove();
    return false;
  }

  if (bar.style.position !== "relative") bar.style.position = "relative";
  const even = match.pace.elapsedFraction * 100;
  const used = Math.max(0, Math.min(100, match.usedPercent));

  if (band === null) {
    band = document.createElement("span");
    band.setAttribute("aria-hidden", "true");
    bar.appendChild(band);
  }
  const kind = used > even ? "ahead" : "under";
  if (band.getAttribute(BAND_ATTR) !== kind) band.setAttribute(BAND_ATTR, kind);
  const bandLeft = `${Math.min(used, even).toFixed(2)}%`;
  const bandWidth = `${Math.abs(used - even).toFixed(2)}%`;
  if (band.style.left !== bandLeft) band.style.left = bandLeft;
  if (band.style.width !== bandWidth) band.style.width = bandWidth;

  if (tick === null) {
    tick = document.createElement("span");
    tick.setAttribute(TICK_ATTR, "");
    tick.setAttribute("aria-hidden", "true");
    bar.appendChild(tick);
  }
  const left = `${even.toFixed(2)}%`;
  if (tick.style.left !== left) tick.style.left = left;

  const expanded = row.getAttribute("aria-expanded") === "true";
  if (expanded || hovered) {
    if (detail === null) {
      detail = document.createElement("span");
      detail.setAttribute(DETAIL_ATTR, "");
      detail.className = "text-2xs text-subtle-foreground tabular-nums";
    }
    if (row.lastElementChild !== detail) row.appendChild(detail);
    const [first, second] = describeDelta(match.pace, match.usedPercent, now);
    setText(detail, `${first}\n${second}`);
  } else {
    detail?.remove();
  }
  return true;
}

function cardRows(header: Element): HTMLElement[] {
  const card = header.parentElement;
  if (card === null) return [];
  return [...card.querySelectorAll<HTMLElement>("button[aria-expanded]")].filter(
    (row) => !header.contains(row),
  );
}

export interface ProviderFailure {
  provider: string;
  machine: string;
  message: string | null;
}

export function parseFailures(body: unknown): ProviderFailure[] {
  const result = (body as { result?: { accounts?: unknown; providers?: unknown } } | null)?.result;
  const providers = result?.accounts ?? result?.providers;
  if (!Array.isArray(providers)) return [];
  return providers
    .filter((provider) => (provider?.status === "error" || provider?.stale === true) && typeof provider.displayName === "string")
    .map((provider) => ({
      provider: provider.displayName as string,
      machine: typeof provider.hostName === "string" ? provider.hostName : "",
      message: typeof provider.message === "string" ? provider.message : null,
    }));
}

export function describeFailures(failures: readonly ProviderFailure[]): string {
  if (failures.length === 0) return "The provider that failed is not known.";
  return failures
    .map((failure) => (failure.message ? `${failure.provider}: ${failure.message}` : `${failure.provider} failed.`))
    .join("\n");
}

const tabName = (tab: Element) => tab.getAttribute("aria-label")?.trim().toLowerCase() ?? "";

function toggleAttribute(element: Element, name: string, on: boolean) {
  if (on === element.hasAttribute(name)) return;
  if (on) element.setAttribute(name, "");
  else element.removeAttribute(name);
}

export function decorateFailure(
  header: Element,
  failures: readonly ProviderFailure[],
  machine: string | null,
  storage: Pick<Storage, "getItem" | "setItem"> | null,
) {
  const here = failures.filter((failure) => machine === null || failure.machine === machine);
  const failed = new Set(here.map((failure) => failure.provider.trim().toLowerCase()));
  for (const tab of header.querySelectorAll('[role="tab"]')) {
    toggleAttribute(tab, FAILED_TAB_ATTR, failed.has(tabName(tab)));
  }

  const card = header.parentElement;
  const status = card?.querySelector<HTMLElement>('[role="status"]') ?? null;
  for (const other of card?.querySelectorAll<HTMLElement>(`[${FAILED_ATTR}]`) ?? []) {
    if (other !== status) clearFailure(other);
  }
  if (status === null) return;
  const text = [...status.childNodes]
    .filter((node) => !(node instanceof Element && (node.hasAttribute(FAILURE_ATTR) || node.hasAttribute(DISMISS_ATTR))))
    .map((node) => node.textContent ?? "")
    .join(" ");
  if (!FAILURE_MESSAGE.test(text)) {
    clearFailure(status);
    return;
  }

  const selectedTab = header.querySelector('[role="tab"][aria-selected="true"]');
  const selected = selectedTab === null ? null : tabName(selectedTab);
  const onFailedTab = selected !== null && failed.has(selected);
  toggleAttribute(status, OTHER_TAB_ATTR, failed.size > 0 && selected !== null && !onFailedTab);
  const shown = onFailedTab
    ? here.filter((failure) => failure.provider.trim().toLowerCase() === selected)
    : here;
  const detail = describeFailures(shown);
  const key = `${machine ?? ""}|${text.trim()}|${detail}`;

  toggleAttribute(status, FAILED_ATTR, true);
  let line = status.querySelector<HTMLElement>(`:scope > [${FAILURE_ATTR}]`);
  if (line === null) {
    line = document.createElement("span");
    line.setAttribute(FAILURE_ATTR, "");
  }
  setText(line, detail);
  let button = status.querySelector<HTMLButtonElement>(`:scope > [${DISMISS_ATTR}]`);
  if (button === null) {
    button = document.createElement("button");
    button.type = "button";
    button.setAttribute(DISMISS_ATTR, "");
    button.setAttribute("aria-label", "Dismiss this message");
    button.title = "Dismiss until the failure changes";
    button.textContent = "×";
  }
  if (status.lastElementChild !== button || button.previousElementSibling !== line) {
    status.append(line, button);
  }
  button.dataset.key = key;
  button.onclick = (event) => {
    event.stopPropagation();
    storage?.setItem(DISMISSED_KEY, button!.dataset.key ?? "");
    status.setAttribute(DISMISSED_ATTR, "");
  };
  toggleAttribute(status, DISMISSED_ATTR, storage?.getItem(DISMISSED_KEY) === key);
}

function clearFailure(status: HTMLElement) {
  status.querySelector(`:scope > [${FAILURE_ATTR}]`)?.remove();
  status.querySelector(`:scope > [${DISMISS_ATTR}]`)?.remove();
  for (const name of [FAILED_ATTR, DISMISSED_ATTR, OTHER_TAB_ATTR]) toggleAttribute(status, name, false);
}

function cardMachine(header: Element): string | null {
  const label = header.querySelector(`[aria-label^="${MACHINE_PREFIX}"]`)?.getAttribute("aria-label");
  return label?.slice(MACHINE_PREFIX.length) ?? null;
}

export function hideTabs(header: Element, hidden: readonly string[]) {
  const tabs = [...header.querySelectorAll<HTMLElement>('[role="tab"]')];
  for (const tab of tabs) {
    const name = tab.getAttribute("aria-label")?.trim().toLowerCase() ?? "";
    const hide = hidden.includes(name);
    if (hide !== tab.hasAttribute(HIDDEN_ATTR)) {
      if (hide) tab.setAttribute(HIDDEN_ATTR, "");
      else tab.removeAttribute(HIDDEN_ATTR);
    }
  }
  const selected = tabs.find((tab) => tab.getAttribute("aria-selected") === "true");
  if (selected?.hasAttribute(HIDDEN_ATTR)) {
    tabs.find((tab) => !tab.hasAttribute(HIDDEN_ATTR))?.click();
  }
}

function decorateCard(
  header: Element,
  providers: readonly CardProvider[],
  now: number,
  hovered: HTMLElement | null,
  decorated: WeakSet<HTMLElement>,
) {
  const tab = header.querySelector('[role="tab"][aria-selected="true"]')?.getAttribute("aria-label") ?? null;
  const provider = tab === "All accounts" ? null : tab;
  const machineLabel =
    header.querySelector(`[aria-label^="${MACHINE_PREFIX}"]`)?.getAttribute("aria-label") ??
    null;
  const machine = machineLabel?.slice(MACHINE_PREFIX.length) ?? null;
  for (const row of cardRows(header)) {
    const label = row.getAttribute("aria-label");
    if (label === null) continue;
    const section = row.closest('section[aria-label]');
    const account = section?.getAttribute("aria-label") ?? null;
    const match = matchRow(providers, provider, machine, label, now, account);
    if (decorateRow(row, match, now, row === hovered)) decorated.add(row);
    else decorated.delete(row);
  }
}

export function mountCardPace({ signal }: { signal: AbortSignal }) {
  if (document.getElementById(STYLE_ID) === null) {
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = STYLE;
    document.head.appendChild(style);
  }

  let providers: CardProvider[] = [];
  let hiddenProviders: string[] = [];
  let failures: ProviderFailure[] = [];
  let fetchedAt = 0;
  let fetching = false;
  let loadedTabs = "";
  const decorated = new WeakSet<HTMLElement>();
  let hovered: HTMLElement | null = null;

  const run = () => {
    if (signal.aborted) return;
    if (hovered !== null && !hovered.isConnected) hovered = null;
    const headers = document.querySelectorAll(HEADER_SELECTOR);
    if (headers.length === 0) return;
    const now = Date.now();
    const tabs = [...headers].flatMap(header => [...header.querySelectorAll('[role="tab"]')].map(tab => tab.getAttribute("aria-label") ?? ""));
    if (now - fetchedAt > REFETCH_MS || JSON.stringify(tabs) !== loadedTabs) void load(tabs);
    for (const header of headers) {
      hideTabs(header, hiddenProviders);
      decorateFailure(header, failures, cardMachine(header), safeStorage());
      decorateCard(header, providers, now, hovered, decorated);
    }
    if (hovered !== null) holdTitle(hovered);
  };

  let frame: number | null = null;
  const schedule = () => {
    if (frame === null)
      frame = window.requestAnimationFrame(() => {
        frame = null;
        run();
      });
  };

  const setHovered = (row: HTMLElement | null) => {
    if (row === hovered) return;
    if (hovered !== null) restoreTitle(hovered);
    hovered = row;
    if (row !== null) holdTitle(row);
    run();
  };

  const canHover = () => window.matchMedia?.(HOVER_QUERY).matches ?? true;
  const rowFrom = (target: EventTarget | null): HTMLElement | null => {
    if (!(target instanceof Element)) return null;
    const row = target.closest("button[aria-expanded]");
    return row instanceof HTMLElement && decorated.has(row) ? row : null;
  };
  const onOver = (event: MouseEvent) => {
    if (!canHover()) return;
    const row = rowFrom(event.target);
    if (row !== null) setHovered(row);
  };
  const onOut = (event: MouseEvent) => {
    if (hovered === null) return;
    const list = hovered.parentElement;
    const next = event.relatedTarget;
    if (!(next instanceof Node && list?.contains(next))) setHovered(null);
  };
  document.addEventListener("mouseover", onOver);
  document.addEventListener("mouseout", onOut);

  async function load(tabs: string[]) {
    if (fetching) return;
    fetching = true;
    fetchedAt = Date.now();
    loadedTabs = JSON.stringify(tabs);
    const post = (url: string, body: unknown) =>
      fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal,
      }).then((response) => response.json());
    try {
      const [settings, own] = await Promise.allSettled([
        post(SETTINGS_RPC_URL, {}), post(OWN_USAGE_RPC_URL, { force: false }),
      ]);
      if (settings.status === "fulfilled") hiddenProviders = parseCardSettings(settings.value);
      if (own.status === "fulfilled") failures = parseFailures(own.value);
      const request = cardUsageRequest(own.status === "fulfilled" ? own.value : null, tabs.filter(tab => !hiddenProviders.includes(tab.toLowerCase())));
      providers = request.providerIds.length
        ? withSavedResets(parseCardUsage(await post(CARD_RPC_URL, request)), own.status === "fulfilled" ? own.value : null)
        : [];
    } catch {
      providers = [];
    } finally {
      fetching = false;
      schedule();
    }
  }

  const observer = new MutationObserver(schedule);
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-label", "aria-selected", "aria-expanded"] });
  const minute = window.setInterval(schedule, REFETCH_MS);
  schedule();

  return () => {
    observer.disconnect();
    window.clearInterval(minute);
    if (frame !== null) window.cancelAnimationFrame(frame);
    document.removeEventListener("mouseover", onOver);
    document.removeEventListener("mouseout", onOut);
    if (hovered !== null) restoreTitle(hovered);
    hovered = null;
    for (const node of document.querySelectorAll(
      `[${TICK_ATTR}], [${BAND_ATTR}], [${DETAIL_ATTR}]`,
    )) {
      node.remove();
    }
    for (const status of document.querySelectorAll<HTMLElement>(`[${FAILED_ATTR}]`)) {
      clearFailure(status);
    }
    for (const tab of document.querySelectorAll(`[${FAILED_TAB_ATTR}]`)) {
      tab.removeAttribute(FAILED_TAB_ATTR);
    }
    for (const tab of document.querySelectorAll(`[${HIDDEN_ATTR}]`)) {
      tab.removeAttribute(HIDDEN_ATTR);
    }
    document.getElementById(STYLE_ID)?.remove();
  };
}
