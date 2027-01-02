import type { JSX } from "@solidjs/web";
import { BuildDetailPage } from "./features/builds/index.ts";
import { EvaluationDetailPage } from "./features/evaluations/index.ts";
import { InfrastructurePage } from "./features/infrastructure/index.ts";
import { JobHistoryPage } from "./features/jobs/index.ts";
import { JobsetEvalsPage, JobsetPage } from "./features/jobsets/index.ts";
import { OverviewPage } from "./features/overview/index.ts";
import { PipelinesPage } from "./features/pipelines/index.ts";
import { ProjectDetailPage, ProjectsPage } from "./features/projects/index.ts";
import { SettingsPage } from "./features/settings/index.ts";
import { AppShell } from "./features/shell/AppShell.tsx";
import { NotFoundPage } from "./features/shell/NotFoundPage.tsx";
import { Router, type RouteDefinition, type RouteSectionProps } from "./router/index.tsx";

function ShellLayout(props: RouteSectionProps): JSX.Element {
  return <AppShell>{props.children}</AppShell>;
}

const routes: readonly RouteDefinition[] = [
  {
    path: "/",
    component: ShellLayout,
    children: [
      { path: "/", component: OverviewPage },
      { path: "/projects", component: ProjectsPage },
      { path: "/project/:project", component: ProjectDetailPage },
      { path: "/jobset/:project/:jobset", component: JobsetPage },
      { path: "/jobset/:project/:jobset/evals", component: JobsetEvalsPage },
      { path: "/eval/:id", component: EvaluationDetailPage },
      { path: "/build/:id", component: BuildDetailPage },
      { path: "/job/:project/:jobset/*job", component: JobHistoryPage },
      { path: "/pipelines", component: PipelinesPage },
      { path: "/infrastructure", component: InfrastructurePage },
      { path: "/settings", component: SettingsPage },
      { path: "/*rest", component: NotFoundPage },
    ],
  },
];

export function App(): JSX.Element {
  return <Router routes={routes} />;
}
