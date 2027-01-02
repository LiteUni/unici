import type { JSX } from "@solidjs/web";
import { createEffect } from "solid-js";
import { useLocation } from "../../router/index.tsx";
import { setShellMeta } from "../../theme/preferences.ts";
import { EmptyState } from "../../ui/controls.tsx";

export function NotFoundPage(): JSX.Element {
  const location = useLocation();
  createEffect(
    () => location.pathname,
    (path) => {
      setShellMeta({
        title: "Not found",
        breadcrumbs: [{ label: "Overview", href: "/" }, { label: "Not found" }],
        backHref: "/",
        jsonUrl: null,
      });
      void path;
    },
  );

  return (
    <EmptyState
      heading="Page not found"
      message={`No route matches "${location.pathname}". Check the URL or return to the overview.`}
      action={<win-hyperlink-button href="/">Return to overview</win-hyperlink-button>}
    />
  );
}
