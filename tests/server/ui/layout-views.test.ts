import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { html } from "../../../src/server/ui/html.ts";
import { renderLayout } from "../../../src/server/ui/layout.ts";
import { renderJobsetView } from "../../../src/server/ui/views.ts";

describe("layout and CSS tokens", () => {
  it("renders meta refresh only for positive finite autoRefreshSec values without inline scripts or styles", () => {
    const withRefresh = renderLayout({
      title: "Live",
      instanceName: "unici",
      cssPath: "/styles.css",
      autoRefreshSec: 5,
      body: html`<p>running</p>`,
    });
    expect(withRefresh).toContain(`<meta http-equiv="refresh" content="5" />`);
    expect(withRefresh).not.toContain("<script");
    expect(withRefresh).not.toContain("style=");

    for (const invalid of [undefined, 0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const rendered = renderLayout({
        title: "Idle",
        instanceName: "unici",
        cssPath: "/styles.css",
        autoRefreshSec: invalid,
        body: html`<p>done</p>`,
      });
      expect(rendered).not.toContain(`http-equiv="refresh"`);
    }
  });

  it("omits boolean HTML attributes when inactive", () => {
    const rendered = renderJobsetView(
      { instanceName: "unici", cssPath: "/styles.css" },
      {
        id: "p1",
        slug: "acme/app",
        displayName: "App",
        description: "",
        forge: "github",
        repoUrl: "https://github.com/acme/app",
        defaultBranch: "main",
        visibility: "public",
        enabled: true,
        createdAt: 0,
        updatedAt: 0,
      },
      {
        id: "j1",
        projectId: "p1",
        name: "main",
        description: "",
        branch: "main",
        flakeRef: null,
        enabled: true,
        hidden: false,
        checkIntervalSec: 300,
        schedulingShares: 100,
        keepNr: 3,
        createdAt: 0,
        updatedAt: 0,
      },
      {
        evalCount: 1,
        scheduledCount: 0,
        succeededCount: 1,
        failedCount: 0,
        lastCheckedAtMs: 0,
      },
      {
        activeTab: "jobs",
        evaluations: [],
        matrix: {
          evaluations: [],
          rows: [],
          availableSystems: ["x86_64-linux"],
          totalMatchedRows: 0,
          totalUnfilteredRows: 0,
          truncated: false,
          evalLimit: 10,
          rowLimit: 200,
        },
        filter: { q: "", system: "", status: "all" },
      },
    );
    expect(rendered).not.toContain(`selected="false"`);
    expect(rendered).not.toContain(`open="false"`);
  });

  it("defines light/dark theme tokens and scrollable sticky matrix rules in public/styles.css", async () => {
    const css = await readFile(resolve(process.cwd(), "public/styles.css"), "utf8");
    expect(css).toContain(":root {");
    expect(css).toContain("@media (prefers-color-scheme: dark)");
    expect(css).toContain("--status-cached:");
    expect(css).toContain(".matrix-wrap {");
    expect(css).toContain(".matrix-sticky-col {");
    expect(css).toContain("position: sticky;");
    expect(css).toContain("overflow-x: auto;");
  });
});
