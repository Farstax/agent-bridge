import { useRef, useState, type ReactNode } from "react";
import { SettingsPanel } from "./DeskDialogs";
import { useBackEntry } from "./DeskBackEntry";
import { useDeskNavigationState, useDeskBackNavigation } from "./DeskNavigation";
import type { DeskAppProps, DeskHostUi } from "./DeskSharedHost";
import { SharedDeskApp } from "./main";
import type { DeskTransportOptions } from "./transport";

const transportOptions: DeskTransportOptions = { guardedRequests: true, requestEvidence: true };
const nativeAuthGuidance = "Sign in with the provider’s native CLI on this installation, then refresh Desk.";

/** Neutral local host: shared Appearance, optional real sign-out, and no managed settings. */
export function LocalDeskApp(props: DeskAppProps & { deskStatus?: string; onSignOut?: () => void | Promise<void> }) {
  const navigation = useDeskNavigationState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [appearanceOpen, setAppearanceOpen] = useState(false);
  const [signOutPending, setSignOutPending] = useState(false);
  const [signOutError, setSignOutError] = useState("");
  const signOutInFlight = useRef(false);
  const signOut = async () => {
    if (!props.onSignOut || signOutInFlight.current) return;
    signOutInFlight.current = true;
    setSignOutPending(true); setSignOutError("");
    try { await props.onSignOut(); }
    catch { setSignOutError("Sign-out could not be confirmed. Try again."); }
    finally { signOutInFlight.current = false; setSignOutPending(false); }
  };
  const settingsHistory = useRef(false), sectionHistory = useRef(false);
  const { pendingBack } = navigation;
  useDeskBackNavigation(navigation);
  useBackEntry(settingsOpen, "agentBridgeDeskSettings", settingsHistory, pendingBack, () => {
    setAppearanceOpen(false); setSettingsOpen(false);
  });
  useBackEntry(settingsOpen && appearanceOpen, "agentBridgeDeskSettingsSection", sectionHistory, pendingBack, () => setAppearanceOpen(false));
  const closeSettings = () => {
    if (settingsHistory.current) { settingsHistory.current = false; pendingBack.current = true; history.back(); }
    else { setAppearanceOpen(false); setSettingsOpen(false); }
  };
  const back = () => {
    if (!appearanceOpen) { closeSettings(); return; }
    if (sectionHistory.current) { sectionHistory.current = false; pendingBack.current = true; history.back(); }
    else setAppearanceOpen(false);
  };
  const host: DeskHostUi = {
    transportOptions, settingsOpen, closeSettings,
    readinessAction: notice => (notice.kind === "provider-auth" || notice.kind === "setup")
      ? <span>{nativeAuthGuidance}</span> : null,
    recoveryAction: code => code === "provider_auth_required"
      ? <span>{nativeAuthGuidance}</span> : null,
    settingsLinks: <button type="button" className="settings-link" onClick={() => {
      if (navigation.menuRef.current && !pendingBack.current) navigation.closeMenu();
      setAppearanceOpen(false); setSettingsOpen(true);
    }}><span className="settings-cog" aria-hidden="true">⚙</span><span>Settings</span></button>,
    settings: ({ appearance }: { appearance: ReactNode }) => settingsOpen ? <SettingsPanel onClose={back}
      title={appearanceOpen ? "Appearance" : "Settings"}
      backLabel={appearanceOpen ? "Back to Settings" : navigation.sidebarOpen ? "Back to menu" : "Back to chat"}>
      {appearanceOpen ? appearance : <nav className="settings-list" aria-label="Settings sections">
        <button type="button" onClick={() => setAppearanceOpen(true)}>Appearance<span aria-hidden="true">›</span></button>
        {props.onSignOut && <button type="button" disabled={signOutPending} onClick={() => void signOut()}>{signOutPending ? "Signing out…" : "Sign out"}<span aria-hidden="true">›</span></button>}
        {signOutError && <p role="alert" className="inline-error">{signOutError}</p>}
      </nav>}
    </SettingsPanel> : null,
  };
  return <SharedDeskApp {...props} navigation={navigation} host={host} />;
}
