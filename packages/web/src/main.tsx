import "@winonweb/tokens/index.css";
import "./styles/workbench.css";
import "./ui/register-controls.ts";
import { render } from "@solidjs/web";
import { App } from "./app.tsx";
import { initializePreferences } from "./theme/preferences.ts";

initializePreferences();

const root = document.getElementById("root");
if (root) {
  render(() => <App />, root);
}
