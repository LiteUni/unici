import { html, joinHtml, safeHref, type SafeHtml } from "./html.ts";

export interface BreadcrumbItem {
  label: string;
  href?: string;
}

export interface LayoutOptions {
  title: string;
  instanceName: string;
  cssPath: string;
  breadcrumbs?: readonly BreadcrumbItem[];
  alternateJsonUrl?: string;
  autoRefreshSec?: number;
  body: SafeHtml;
}

function renderBreadcrumbs(items: readonly BreadcrumbItem[]): SafeHtml {
  if (items.length === 0) {
    return html``;
  }
  const nodes = items.map((item, index) => {
    const isLast = index === items.length - 1;
    const href = !isLast ? safeHref(item.href) : null;
    if (href !== null) {
      return html`<li><a href="${href}">${item.label}</a></li>`;
    }
    return html`<li aria-current="${isLast ? "page" : "false"}">${item.label}</li>`;
  });
  return html`
    <nav class="breadcrumbs" aria-label="Breadcrumb">
      <ol>
        ${joinHtml(nodes)}
      </ol>
    </nav>
  `;
}

export function renderLayout(options: LayoutOptions): string {
  const safeCssPath = safeHref(options.cssPath) ?? "/styles.css";
  const safeJsonUrl = safeHref(options.alternateJsonUrl);
  const refreshSec =
    options.autoRefreshSec !== undefined &&
    Number.isFinite(options.autoRefreshSec) &&
    options.autoRefreshSec > 0
      ? Math.round(options.autoRefreshSec)
      : null;
  const fullTitle =
    options.title === options.instanceName
      ? options.instanceName
      : `${options.title} — ${options.instanceName}`;

  const doc = html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
        <meta name="color-scheme" content="light dark" />
        ${refreshSec !== null ? html`<meta http-equiv="refresh" content="${refreshSec}" />` : null}
        <title>${fullTitle}</title>
        <link rel="stylesheet" href="${safeCssPath}" />
        ${safeJsonUrl ? html`<link rel="alternate" type="application/json" href="${safeJsonUrl}" />` : null}
      </head>
      <body>
        <a class="skip-link" href="#main">Skip to content</a>
        <header class="site-header">
          <div class="container header-inner">
            <a class="brand" href="/">${options.instanceName}</a>
            <nav class="top-nav" aria-label="Primary">
              <a class="nav-link" href="/">Dashboard</a>
              ${safeJsonUrl ? html`<a class="nav-link nav-link-muted" href="${safeJsonUrl}">JSON</a>` : null}
            </nav>
          </div>
        </header>
        <main id="main" class="container page-main">
          ${renderBreadcrumbs(options.breadcrumbs ?? [])} ${options.body}
        </main>
        <footer class="site-footer">
          <div class="container footer-inner">
            <span>${options.instanceName}</span>
            ${safeJsonUrl ? html`<a href="${safeJsonUrl}">API JSON</a>` : null}
          </div>
        </footer>
      </body>
    </html>`;
  return doc.value;
}
