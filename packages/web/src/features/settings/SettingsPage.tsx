import type { Theme } from "@winonweb/tokens/theme";
import type { JSX } from "@solidjs/web";
import type { WinComboBox } from "@winonweb/components/combo-box.js";
import type { WinInfoBar } from "@winonweb/components/info-bar.js";
import type { WinSegmented } from "@winonweb/components/segmented.js";
import type { WinTextBox } from "@winonweb/components/text-box.js";
import type { WinToggleSwitch } from "@winonweb/components/toggle-switch.js";
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import { fetchOverview } from "../../api/client.ts";
import { createQuery } from "../../api/query.ts";
import {
  accentPresets,
  autoRefreshOptions,
  preferences,
  resetPreferences,
  setShellMeta,
  updatePreferences,
  type AutoRefreshIntervalSec,
} from "../../theme/preferences.ts";
import {
  bindWinEvents,
  CopyButton,
  ErrorBanner,
  iconGlyphs,
  LoadingState,
  WinIcon,
} from "../../ui/controls.tsx";
import { safeInstanceOriginUrl, validateAccentInput } from "./helpers.ts";
import "./settings.css";

const themeChoices: readonly { value: Theme; label: string }[] = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

export function SettingsPage(): JSX.Element {
  const [themeEl, setThemeEl] = createSignal<WinSegmented>();
  const [hexEl, setHexEl] = createSignal<WinTextBox>();
  const [densityEl, setDensityEl] = createSignal<WinToggleSwitch>();
  const [wrapLogsEl, setWrapLogsEl] = createSignal<WinToggleSwitch>();
  const [autoRefreshEl, setAutoRefreshEl] = createSignal<WinToggleSwitch>();
  const [intervalEl, setIntervalEl] = createSignal<WinComboBox>();
  const [resetInfoEl, setResetInfoEl] = createSignal<WinInfoBar>();

  const [hexDraft, setHexDraft] = createSignal(preferences().accentColor ?? "");
  const [hexError, setHexError] = createSignal<string | null>(null);
  const [resetMessage, setResetMessage] = createSignal(false);

  const overviewQuery = createQuery({
    key: ["overview"],
    fetcher: (signal) => fetchOverview(signal),
  });

  createEffect(
    () => overviewQuery.refetch,
    () => {
      setShellMeta({
        title: "Settings",
        breadcrumbs: [{ label: "Settings" }],
        jsonUrl: null,
        backHref: "/",
        onRefresh: () => {
          void overviewQuery.refetch();
        },
      });
    },
  );

  const activeAccentLabel = createMemo(() => {
    const current = preferences().accentColor;
    if (!current) {
      return "System blue";
    }
    const preset = accentPresets.find((item) => item.hex === current);
    return preset ? `${preset.label} (${current})` : current;
  });

  createEffect(
    () => preferences().accentColor,
    (accent) => {
      const nextValue = accent ?? "";
      setHexDraft(nextValue);
      setHexError(null);
      const el = hexEl();
      if (el && el.value !== nextValue) {
        el.value = nextValue;
      }
    },
  );

  bindWinEvents(themeEl, (el, signal) => {
    el.addEventListener(
      "selectionchanged",
      (event) => {
        const detail = (event as CustomEvent<{ item?: { value?: string } }>).detail;
        const chosen = detail.item?.value as Theme | undefined;
        if (chosen && themeChoices.some((item) => item.value === chosen)) {
          setResetMessage(false);
          updatePreferences({ theme: chosen });
        }
      },
      { signal },
    );
  });

  bindWinEvents(hexEl, (el, signal) => {
    el.addEventListener(
      "input",
      (event) => {
        const value = (event.currentTarget as WinTextBox).value ?? "";
        setHexDraft(value);
        if (hexError() !== null) {
          const check = validateAccentInput(value);
          if (check.valid || value.trim().length === 0) {
            setHexError(null);
          }
        }
      },
      { signal },
    );
    el.addEventListener(
      "blur",
      (event) => {
        const value = (event.currentTarget as WinTextBox).value ?? "";
        if (value.trim().length === 0) {
          setHexError(null);
          return;
        }
        const check = validateAccentInput(value);
        if (!check.valid) {
          setHexError(check.error);
        } else {
          setHexError(null);
        }
      },
      { signal },
    );
  });

  bindWinEvents(densityEl, (el, signal) => {
    el.addEventListener(
      "change",
      (event) => {
        setResetMessage(false);
        updatePreferences({ compactDensity: (event.currentTarget as WinToggleSwitch).checked });
      },
      { signal },
    );
  });

  bindWinEvents(wrapLogsEl, (el, signal) => {
    el.addEventListener(
      "change",
      (event) => {
        setResetMessage(false);
        updatePreferences({ wrapLogs: (event.currentTarget as WinToggleSwitch).checked });
      },
      { signal },
    );
  });

  bindWinEvents(autoRefreshEl, (el, signal) => {
    el.addEventListener(
      "change",
      (event) => {
        setResetMessage(false);
        updatePreferences({
          autoRefreshEnabled: (event.currentTarget as WinToggleSwitch).checked,
        });
      },
      { signal },
    );
  });

  bindWinEvents(intervalEl, (el, signal) => {
    el.addEventListener(
      "change",
      (event) => {
        const parsed = Number((event.currentTarget as WinComboBox).value);
        if (autoRefreshOptions.includes(parsed as AutoRefreshIntervalSec)) {
          setResetMessage(false);
          updatePreferences({ autoRefreshSec: parsed as AutoRefreshIntervalSec });
        }
      },
      { signal },
    );
  });

  bindWinEvents(resetInfoEl, (el, signal) => {
    el.addEventListener(
      "closed",
      () => {
        setResetMessage(false);
      },
      { signal },
    );
  });

  createEffect(
    () => preferences().compactDensity,
    (checked) => {
      const el = densityEl();
      if (el && el.checked !== checked) {
        el.checked = checked;
      }
    },
  );

  createEffect(
    () => preferences().wrapLogs,
    (checked) => {
      const el = wrapLogsEl();
      if (el && el.checked !== checked) {
        el.checked = checked;
      }
    },
  );

  createEffect(
    () => preferences().autoRefreshEnabled,
    (checked) => {
      const el = autoRefreshEl();
      if (el && el.checked !== checked) {
        el.checked = checked;
      }
    },
  );

  createEffect(
    () => String(preferences().autoRefreshSec),
    (val) => {
      const el = intervalEl();
      if (el && el.value !== val) {
        el.value = val;
      }
    },
  );

  function handleCustomAccentSubmit(event: SubmitEvent): void {
    event.preventDefault();
    const raw = hexDraft().trim();
    if (raw.length === 0) {
      setHexError(null);
      setResetMessage(false);
      updatePreferences({ accentColor: null });
      return;
    }
    const result = validateAccentInput(raw);
    if (!result.valid || !result.normalized) {
      setHexError(result.error);
      hexEl()?.focus();
      return;
    }
    setHexError(null);
    setResetMessage(false);
    updatePreferences({ accentColor: result.normalized });
  }

  function handleReset(): void {
    resetPreferences();
    setHexError(null);
    setResetMessage(true);
  }

  const themeSelectedIndex = createMemo(() =>
    themeChoices.findIndex((item) => item.value === preferences().theme),
  );

  return (
    <div class="settings-page">
      <Show when={resetMessage()}>
        <win-info-bar
          ref={setResetInfoEl}
          open
          severity="success"
          heading="Preferences reset"
          message="Theme, accent color, density, log wrapping, and auto-refresh were restored to defaults."
        />
      </Show>

      <section class="settings-group">
        <h2 class="settings-group-title">Appearance</h2>
        <div class="settings-stack">
          <win-settings-card
            icon={iconGlyphs.sun}
            header="Theme"
            description="Choose light, dark, or match your operating system"
          >
            <win-segmented
              ref={setThemeEl}
              aria-label="Theme"
              selected-index={themeSelectedIndex()}
            >
              <For each={themeChoices}>
                {(choice) => (
                  <win-segmented-item
                    value={choice.value}
                    selected={preferences().theme === choice.value}
                  >
                    {choice.label}
                  </win-segmented-item>
                )}
              </For>
            </win-segmented>
          </win-settings-card>

          <win-settings-expander
            icon={iconGlyphs.color}
            header="Accent color"
            description="Highlight color for primary actions, selection, and focus rings"
            expanded
          >
            <span class="settings-accent-summary">
              <span
                class="settings-swatch-dot"
                style={{
                  "background-color":
                    preferences().accentColor ?? "var(--win-accent-fill-color-default)",
                }}
                aria-hidden="true"
              />
              <span>{activeAccentLabel()}</span>
            </span>

            <win-settings-card
              slot="items"
              header="Preset colors"
              content-alignment="vertical"
              horizontal-content-alignment="left"
            >
              <div class="settings-swatch-grid" role="group" aria-label="Accent color presets">
                <For each={accentPresets}>
                  {(preset) => {
                    const selected = () => preferences().accentColor === preset.hex;
                    return (
                      <button
                        type="button"
                        class="settings-swatch-button"
                        data-system={preset.hex === null ? "true" : undefined}
                        aria-label={preset.label}
                        aria-pressed={selected() ? "true" : "false"}
                        style={{
                          "background-color": preset.hex ?? "var(--win-accent-fill-color-default)",
                        }}
                        onClick={() => {
                          setHexError(null);
                          setResetMessage(false);
                          updatePreferences({ accentColor: preset.hex });
                        }}
                      >
                        <Show when={selected()}>
                          <WinIcon glyph={iconGlyphs.check} />
                        </Show>
                        <win-tooltip>{preset.hex ?? "Follow system accent"}</win-tooltip>
                      </button>
                    );
                  }}
                </For>
              </div>
            </win-settings-card>

            <win-settings-card
              slot="items"
              header="Custom hex color"
              description="Enter a six-digit hex value (e.g. #0067c0)"
              content-alignment="vertical"
              horizontal-content-alignment="left"
            >
              <form class="settings-hex-form" novalidate onSubmit={handleCustomAccentSubmit}>
                <win-text-box
                  ref={setHexEl}
                  class="settings-hex-input"
                  placeholder="#0067c0"
                  aria-label="Custom accent hex color"
                  value={hexDraft()}
                >
                  <Show when={hexError()}>
                    {(msg) => (
                      <span slot="description" class="settings-field-error">
                        {msg()}
                      </span>
                    )}
                  </Show>
                </win-text-box>
                <win-button type="submit" appearance="accent">
                  Apply
                </win-button>
                <Show when={preferences().accentColor !== null}>
                  <win-button
                    onClick={() => {
                      setHexError(null);
                      setResetMessage(false);
                      updatePreferences({ accentColor: null });
                    }}
                  >
                    Use default
                  </win-button>
                </Show>
              </form>
            </win-settings-card>
          </win-settings-expander>

          <win-settings-card
            icon={iconGlyphs.table}
            header="Compact density"
            description="Reduce vertical padding in tables and dense lists"
          >
            <win-toggle-switch
              ref={setDensityEl}
              checked={preferences().compactDensity}
              on-content="Compact"
              off-content="Standard"
            />
          </win-settings-card>

          <win-settings-card
            icon={iconGlyphs.document}
            header="Wrap log lines by default"
            description="Wrap long lines inside build log consoles and code blocks"
          >
            <win-toggle-switch
              ref={setWrapLogsEl}
              checked={preferences().wrapLogs}
              on-content="On"
              off-content="Off"
            />
          </win-settings-card>
        </div>
      </section>

      <section class="settings-group">
        <h2 class="settings-group-title">Live data</h2>
        <div class="settings-stack">
          <win-settings-expander
            icon={iconGlyphs.sync}
            header="Auto-refresh"
            description="Refresh active views while this tab is visible"
            expanded
          >
            <win-toggle-switch
              ref={setAutoRefreshEl}
              checked={preferences().autoRefreshEnabled}
              on-content="On"
              off-content="Off"
            />
            <win-settings-card
              slot="items"
              header="Refresh interval"
              description="Time between automatic background requests"
            >
              <win-combo-box
                ref={setIntervalEl}
                aria-label="Refresh interval"
                value={String(preferences().autoRefreshSec)}
                disabled={!preferences().autoRefreshEnabled}
              >
                <For each={autoRefreshOptions}>
                  {(seconds) => (
                    <win-combo-box-item
                      value={String(seconds)}
                      selected={preferences().autoRefreshSec === seconds}
                    >
                      {seconds} seconds
                    </win-combo-box-item>
                  )}
                </For>
              </win-combo-box>
            </win-settings-card>
          </win-settings-expander>

          <win-settings-card
            icon={iconGlyphs.refresh}
            header="Reset preferences"
            description="Restore appearance and refresh settings to defaults"
          >
            <win-button onClick={handleReset}>Reset to defaults</win-button>
          </win-settings-card>
        </div>
      </section>

      <section class="settings-group">
        <h2 class="settings-group-title">Instance</h2>
        <Show when={overviewQuery.isLoading()}>
          <LoadingState label="Loading instance information…" />
        </Show>

        <Show when={overviewQuery.error()}>
          {(err) => (
            <ErrorBanner
              heading="Could not load instance information"
              error={err()}
              onRetry={() => {
                void overviewQuery.refetch();
              }}
            />
          )}
        </Show>

        <Show when={overviewQuery.data()}>
          {(data) => {
            const originHref = () => safeInstanceOriginUrl(data().instance.publicBaseUrl);
            return (
              <div class="settings-stack">
                <win-settings-card icon={iconGlyphs.globe} header="Instance name">
                  <span class="settings-instance-value">{data().instance.name}</span>
                </win-settings-card>

                <win-settings-card
                  icon={iconGlyphs.share}
                  header="Spindle integration"
                  description={data().instance.spindleEnabled ? "Enabled" : "Disabled"}
                >
                  <Show
                    when={data().instance.spindleDid}
                    fallback={<span class="muted">No DID configured</span>}
                  >
                    {(did) => (
                      <span class="settings-instance-value">
                        <span class="mono">{did()}</span>
                        <CopyButton text={did()} label="Copy DID" appearance="subtle" />
                      </span>
                    )}
                  </Show>
                </win-settings-card>

                <win-settings-card icon={iconGlyphs.link} header="Public base URL">
                  <span class="settings-instance-value">
                    <Show
                      when={originHref()}
                      fallback={<span class="mono">{data().instance.publicBaseUrl}</span>}
                    >
                      {(href) => (
                        <a href={href()} target="_blank" rel="noopener noreferrer" class="mono">
                          {data().instance.publicBaseUrl}
                        </a>
                      )}
                    </Show>
                    <CopyButton
                      text={data().instance.publicBaseUrl}
                      label="Copy"
                      appearance="subtle"
                    />
                  </span>
                </win-settings-card>

                <win-settings-expander
                  icon={iconGlyphs.document}
                  header="Instance endpoints"
                  description="Health, identity, and Hydra-compatible JSON routes"
                  expanded
                >
                  <win-settings-card slot="items" header="Health check">
                    <win-hyperlink-button href="/healthz" target="_blank" rel="noopener noreferrer">
                      /healthz
                    </win-hyperlink-button>
                  </win-settings-card>
                  <win-settings-card slot="items" header="DID document">
                    <win-hyperlink-button
                      href="/.well-known/did.json"
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      /.well-known/did.json
                    </win-hyperlink-button>
                  </win-settings-card>
                  <win-settings-card slot="items" header="Hydra JSON index">
                    <win-hyperlink-button
                      href="/?format=json"
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      /?format=json
                    </win-hyperlink-button>
                  </win-settings-card>
                </win-settings-expander>
              </div>
            );
          }}
        </Show>
      </section>
    </div>
  );
}
