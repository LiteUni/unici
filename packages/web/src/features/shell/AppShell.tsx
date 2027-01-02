import type {
  AutoSuggestBoxQuerySubmittedDetail,
  AutoSuggestBoxTextChangedDetail,
  WinAutoSuggestBox,
} from "@winonweb/components/auto-suggest-box.js";
import type {
  BreadcrumbBarItemClickDetail,
  WinBreadcrumbBar,
} from "@winonweb/components/breadcrumb-bar.js";
import type {
  NavigationViewItemInvokedDetail,
  WinNavigationView,
} from "@winonweb/components/navigation-view.js";
import { actualTheme, onThemeChange } from "@winonweb/tokens/theme";
import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { fetchOverview, hydraJsonUrl } from "../../api/client.ts";
import { createQuery } from "../../api/query.ts";
import { useLocation, useNavigate } from "../../router/index.tsx";
import {
  activeAttemptCount,
  preferences,
  setActiveAttemptCount,
  shellMeta,
  updatePreferences,
} from "../../theme/preferences.ts";
import { bindWinEvents, iconGlyphs, WinIcon } from "../../ui/controls.tsx";

interface JumpSuggestion {
  label: string;
  href: string;
}

interface NavEntry {
  href: string;
  label: string;
  icon: string;
  match: (pathname: string) => boolean;
}

const primaryNavEntries: readonly NavEntry[] = [
  {
    href: "/",
    label: "Overview",
    icon: iconGlyphs.home,
    match: (path) => path === "/",
  },
  {
    href: "/projects",
    label: "Projects",
    icon: iconGlyphs.folder,
    match: (path) =>
      path === "/projects" ||
      path.startsWith("/project/") ||
      path.startsWith("/jobset/") ||
      path.startsWith("/eval/") ||
      path.startsWith("/build/") ||
      path.startsWith("/job/"),
  },
  {
    href: "/pipelines",
    label: "Pipelines",
    icon: iconGlyphs.play,
    match: (path) => path === "/pipelines" || path.startsWith("/pipelines/"),
  },
  {
    href: "/infrastructure",
    label: "Infrastructure",
    icon: iconGlyphs.infrastructure,
    match: (path) => path === "/infrastructure" || path.startsWith("/infrastructure/"),
  },
];

export function AppShell(props: { children: JSX.Element }): JSX.Element {
  const location = useLocation();
  const navigate = useNavigate();

  const [navEl, setNavEl] = createSignal<WinNavigationView>();
  const [breadcrumbEl, setBreadcrumbEl] = createSignal<WinBreadcrumbBar>();
  const [searchEl, setSearchEl] = createSignal<WinAutoSuggestBox>();

  const overviewQuery = createQuery({
    key: ["overview"],
    fetcher: (signal) => fetchOverview(signal),
    autoRefresh: true,
  });

  createEffect(
    () => overviewQuery.data()?.counts.activeAttempts,
    (count) => {
      if (count !== undefined) {
        setActiveAttemptCount(count);
      }
    },
  );

  const [resolvedSystemTheme, setResolvedSystemTheme] = createSignal<"light" | "dark">(
    actualTheme(),
  );
  onCleanup(onThemeChange(setResolvedSystemTheme));

  const effectiveTheme = createMemo<"light" | "dark">(() => {
    const chosen = preferences().theme;
    if (chosen === "light" || chosen === "dark") {
      return chosen;
    }
    return resolvedSystemTheme();
  });

  const alternateJsonUrl = createMemo(() => {
    const explicit = shellMeta().jsonUrl;
    if (explicit) {
      return explicit;
    }
    return hydraJsonUrl(location.pathname, location.search);
  });

  const backEnabled = createMemo(() => shellMeta().backHref !== null || location.pathname !== "/");

  function buildSuggestions(rawQuery: string): JumpSuggestion[] {
    const query = rawQuery.trim();
    const lowered = query.toLowerCase();
    const projects = overviewQuery.data()?.projects ?? [];
    const results: JumpSuggestion[] = [];

    for (const item of projects) {
      const slug = item.project.slug;
      const displayName = item.project.displayName;
      if (
        lowered.length === 0 ||
        slug.toLowerCase().includes(lowered) ||
        displayName.toLowerCase().includes(lowered)
      ) {
        results.push({
          label: displayName && displayName !== slug ? `${slug} — ${displayName}` : slug,
          href: `/project/${encodeURIComponent(slug)}`,
        });
      }
    }

    if (query.length > 0 && !query.includes(" ")) {
      results.push({
        label: `Open evaluation ${query}`,
        href: `/eval/${encodeURIComponent(query)}`,
      });
      results.push({
        label: `Open build ${query}`,
        href: `/build/${encodeURIComponent(query)}`,
      });
    }

    return results.slice(0, 10);
  }

  bindWinEvents(navEl, (el, signal) => {
    el.addEventListener(
      "iteminvoked",
      (event) => {
        const detail = (event as CustomEvent<NavigationViewItemInvokedDetail>).detail;
        const target = detail.item?.value;
        if (target) {
          navigate(target);
        }
      },
      { signal },
    );
    el.addEventListener(
      "backrequested",
      () => {
        const explicitBack = shellMeta().backHref;
        if (explicitBack) {
          navigate(explicitBack);
          return;
        }
        if (window.history.length > 1) {
          window.history.back();
        } else {
          navigate("/");
        }
      },
      { signal },
    );
  });

  bindWinEvents(breadcrumbEl, (el, signal) => {
    el.addEventListener(
      "itemclick",
      (event) => {
        const detail = (event as CustomEvent<BreadcrumbBarItemClickDetail>).detail;
        const href = detail.item.href;
        if (href && href.startsWith("/")) {
          event.preventDefault();
          navigate(href);
        }
      },
      { signal },
    );
  });

  bindWinEvents(searchEl, (el, signal) => {
    el.addEventListener(
      "textchanged",
      (event) => {
        const detail = (event as CustomEvent<AutoSuggestBoxTextChangedDetail>).detail;
        if (detail.reason !== "user-input") {
          return;
        }
        el.itemsSource = buildSuggestions(detail.text);
      },
      { signal },
    );
    el.addEventListener(
      "querysubmitted",
      (event) => {
        const detail = (event as CustomEvent<AutoSuggestBoxQuerySubmittedDetail>).detail;
        const chosen = detail.chosenSuggestion as JumpSuggestion | null | undefined;
        if (chosen && typeof chosen.href === "string") {
          navigate(chosen.href);
          el.value = "";
          el.itemsSource = [];
          return;
        }
        const candidates = buildSuggestions(detail.queryText);
        if (candidates[0]) {
          navigate(candidates[0].href);
          el.value = "";
          el.itemsSource = [];
        }
      },
      { signal },
    );
  });

  function toggleThemeQuick(): void {
    updatePreferences({ theme: effectiveTheme() === "dark" ? "light" : "dark" });
  }

  return (
    <win-navigation-view
      ref={setNavEl}
      class="app-shell"
      label="Primary navigation"
      pane-title="unici"
      open-pane-length={240}
      no-settings
      back-button="auto"
      back-enabled={backEnabled()}
    >
      <win-auto-suggest-box
        ref={setSearchEl}
        slot="auto-suggest-box"
        class="shell-search-box"
        placeholder="Jump to project or ID"
        query-icon={iconGlyphs.search}
        query-label="Jump"
        text-member-path="label"
        aria-label="Jump to project, evaluation, or build ID"
      />

      <For each={primaryNavEntries}>
        {(entry) => (
          <win-navigation-view-item
            slot="menu"
            icon={entry.icon}
            value={entry.href}
            selected={entry.match(location.pathname)}
          >
            {entry.label}
            <Show when={entry.href === "/infrastructure" && activeAttemptCount() > 0}>
              <win-info-badge
                slot="info-badge"
                severity="attention"
                value={activeAttemptCount()}
                aria-label={`${activeAttemptCount()} active build attempts`}
              />
            </Show>
          </win-navigation-view-item>
        )}
      </For>

      <win-navigation-view-item
        slot="footer-menu"
        icon={iconGlyphs.settings}
        value="/settings"
        selected={location.pathname === "/settings"}
      >
        Settings
      </win-navigation-view-item>

      <div slot="header" class="shell-header">
        <div class="shell-header-main">
          <win-breadcrumb-bar
            ref={setBreadcrumbEl}
            class="shell-breadcrumb"
            aria-label="Breadcrumb"
          >
            <For each={shellMeta().breadcrumbs}>
              {(crumb) => (
                <win-breadcrumb-bar-item href={crumb.href}>{crumb.label}</win-breadcrumb-bar-item>
              )}
            </For>
          </win-breadcrumb-bar>
        </div>

        <div class="shell-header-actions">
          <Show when={shellMeta().onRefresh}>
            <win-button
              id="shell-refresh-btn"
              appearance="subtle"
              aria-label="Refresh view"
              onClick={() => {
                shellMeta().onRefresh?.();
                if (location.pathname !== "/") {
                  void overviewQuery.refetch();
                }
              }}
            >
              <WinIcon slot="icon" glyph={iconGlyphs.refresh} />
              <win-tooltip placement="bottom">Refresh</win-tooltip>
            </win-button>
          </Show>

          <Show when={alternateJsonUrl()}>
            {(url) => (
              <win-hyperlink-button
                href={url()}
                target="_blank"
                rel="noopener noreferrer"
                aria-label="Open Hydra JSON for this route"
              >
                JSON
              </win-hyperlink-button>
            )}
          </Show>

          <win-button
            id="shell-theme-btn"
            appearance="subtle"
            aria-label={
              effectiveTheme() === "dark" ? "Switch to light theme" : "Switch to dark theme"
            }
            onClick={toggleThemeQuick}
          >
            <WinIcon
              slot="icon"
              glyph={effectiveTheme() === "dark" ? iconGlyphs.sun : iconGlyphs.moon}
            />
            <win-tooltip placement="bottom">
              {effectiveTheme() === "dark" ? "Light theme" : "Dark theme"}
            </win-tooltip>
          </win-button>
        </div>
      </div>

      <main class="page-scroll">{props.children}</main>
    </win-navigation-view>
  );
}
