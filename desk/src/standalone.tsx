import { createRoot } from "react-dom/client";
import { LocalDeskApp } from "./DeskLocalApp";
import { deskApiPrefix } from "./transport";
import { parseStandaloneDeskPage, confirmStandaloneSignOut } from "./standaloneAuth";
import type { ReadingPosition } from "./readingPosition";
import "./standaloneTheme.css";

const root = document.getElementById("root");
if (!root) throw new Error("Desk page root missing");
const config = parseStandaloneDeskPage(root.dataset, location.pathname);

if (!config) {
  root.setAttribute("role", "alert");
  root.textContent = "This page has no verified Desk installation configuration.";
} else {
  const { installationId, apiBaseHref } = config;
  const pairing = () => location.replace(apiBaseHref);
  // The local host awaits this action and surfaces a failure; only an
  // authoritative sign-out or already-expired session returns to pairing.
  const signOut = async () => {
    await confirmStandaloneSignOut(deskApiPrefix(apiBaseHref));
    pairing();
  };
  createRoot(root).render(<LocalDeskApp
    workspaceId={installationId}
    apiBaseHref={apiBaseHref}
    readingPositions={new Map<string, ReadingPosition>()}
    onSessionEnded={pairing}
    onSignOut={signOut}
  />);
}
