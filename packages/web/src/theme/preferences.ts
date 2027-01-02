import { applyAccent, clearAccent } from "@winonweb/tokens/accent";
import { applyTheme, type Theme } from "@winonweb/tokens/theme";
import { createSignal } from "solid-js";
import * as v from "valibot";

export type AutoRefreshIntervalSec = 3 | 5 | 10 | 30;

export interface Preferences {
  theme: Theme;
  accentColor: string | null;
  autoRefreshEnabled: boolean;
  autoRefreshSec: AutoRefreshIntervalSec;
  compactDensity: boolean;
  wrapLogs: boolean;
}

export interface AccentPreset {
  id: string;
  label: string;
  hex: string | null;
}

export interface BreadcrumbItem {
  label: string;
  href?: string;
}

export interface ShellMeta {
  title: string;
  breadcrumbs: BreadcrumbItem[];
  jsonUrl: string | null;
  backHref: string | null;
  onRefresh: (() => void) | null;
}

const storageKey = "unici.preferences.v1";

export const accentPresets: readonly AccentPreset[] = [
  { id: "default", label: "System blue", hex: null },
  { id: "cobalt", label: "Cobalt", hex: "#0067c0" },
  { id: "teal", label: "Teal", hex: "#008272" },
  { id: "emerald", label: "Emerald", hex: "#107c10" },
  { id: "iris", label: "Iris", hex: "#5c2d91" },
  { id: "amber", label: "Amber", hex: "#ca5010" },
  { id: "crimson", label: "Crimson", hex: "#d13438" },
  { id: "slate", label: "Slate", hex: "#4c5b6e" },
];

export const autoRefreshOptions: readonly AutoRefreshIntervalSec[] = [3, 5, 10, 30];

export const defaultPreferences: Preferences = {
  theme: "system",
  accentColor: null,
  autoRefreshEnabled: true,
  autoRefreshSec: 5,
  compactDensity: false,
  wrapLogs: false,
};

const preferencesSchema = v.object({
  theme: v.optional(v.picklist(["system", "light", "dark"]), "system"),
  accentColor: v.optional(v.nullable(v.string()), null),
  autoRefreshEnabled: v.optional(v.boolean(), true),
  autoRefreshSec: v.optional(
    v.union([v.literal(3), v.literal(5), v.literal(10), v.literal(30)]),
    5,
  ),
  compactDensity: v.optional(v.boolean(), false),
  wrapLogs: v.optional(v.boolean(), false),
});

function isHexDigit(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

export function normalizeHexColor(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0) {
    return null;
  }
  const value = trimmed.startsWith("#") ? trimmed : `#${trimmed}`;
  if (value.length !== 7) {
    return null;
  }
  for (let index = 1; index < 7; index += 1) {
    if (!isHexDigit(value.charCodeAt(index))) {
      return null;
    }
  }
  return value;
}

export function isValidHexColor(raw: string): boolean {
  return normalizeHexColor(raw) !== null;
}

function loadInitialPreferences(): Preferences {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) {
      return defaultPreferences;
    }
    const parsedJson: unknown = JSON.parse(raw);
    const result = v.safeParse(preferencesSchema, parsedJson);
    if (!result.success) {
      return defaultPreferences;
    }
    const normalizedAccent = result.output.accentColor
      ? normalizeHexColor(result.output.accentColor)
      : null;
    return {
      ...result.output,
      accentColor: normalizedAccent,
    };
  } catch {
    return defaultPreferences;
  }
}

function savePreferences(next: Preferences): void {
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(next));
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

function applyPreferencesToDocument(prefs: Preferences): void {
  applyTheme(prefs.theme);
  if (prefs.accentColor) {
    applyAccent(prefs.accentColor);
  } else {
    clearAccent();
  }
  const root = document.documentElement;
  if (prefs.compactDensity) {
    root.dataset.density = "compact";
  } else {
    delete root.dataset.density;
  }
}

const [preferences, setPreferencesSignal] = createSignal<Preferences>(defaultPreferences);
const [shellMeta, setShellMetaSignal] = createSignal<ShellMeta>({
  title: "Overview",
  breadcrumbs: [{ label: "Overview" }],
  jsonUrl: "/?format=json",
  backHref: null,
  onRefresh: null,
});
const [activeAttemptCount, setActiveAttemptCount] = createSignal(0);

export { activeAttemptCount, preferences, setActiveAttemptCount, shellMeta };

export function initializePreferences(): Preferences {
  const loaded = loadInitialPreferences();
  setPreferencesSignal(loaded);
  applyPreferencesToDocument(loaded);
  return loaded;
}

export function updatePreferences(patch: Partial<Preferences>): Preferences {
  const current = preferences();
  const accentColor =
    patch.accentColor === undefined
      ? current.accentColor
      : patch.accentColor === null
        ? null
        : (normalizeHexColor(patch.accentColor) ?? current.accentColor);
  const next: Preferences = {
    ...current,
    ...patch,
    accentColor,
  };
  setPreferencesSignal(next);
  applyPreferencesToDocument(next);
  savePreferences(next);
  return next;
}

export function resetPreferences(): Preferences {
  setPreferencesSignal(defaultPreferences);
  applyPreferencesToDocument(defaultPreferences);
  savePreferences(defaultPreferences);
  return defaultPreferences;
}

export function setShellMeta(meta: Partial<ShellMeta> & Pick<ShellMeta, "title">): void {
  const next: ShellMeta = {
    title: meta.title,
    breadcrumbs: meta.breadcrumbs ?? [{ label: meta.title }],
    jsonUrl: meta.jsonUrl ?? null,
    backHref: meta.backHref ?? null,
    onRefresh: meta.onRefresh ?? null,
  };
  setShellMetaSignal(next);
  document.title = `${next.title} · unici`;
}

export function setBreadcrumbs(breadcrumbs: BreadcrumbItem[], jsonUrl?: string | null): void {
  const last = breadcrumbs[breadcrumbs.length - 1];
  const title = last?.label ?? "unici";
  setShellMeta({
    title,
    breadcrumbs,
    jsonUrl: jsonUrl ?? null,
  });
}
