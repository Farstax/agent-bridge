import { useEffect, useRef, useState } from "react";
import type { DeskCommandResult } from "./types";
import { useBackEntry } from "./DeskBackEntry";

/** One shared browser navigation state; hosts mount their settings history after it. */
export function useDeskNavigationState(initialDrawerOpen = false) {
  const [commandResult, setCommandResult] = useState<{ command: string; result: DeskCommandResult; guided?: true } | null>(null);
  const commandResultRef = useRef(commandResult);
  commandResultRef.current = commandResult;
  const commandResultHistory = useRef(false);
  const [sidebarOpen, setSidebarOpen] = useState(initialDrawerOpen);
  // One active menu: Workstreams, row actions, or a Quick Actions bottom sheet.
  const [menu, setMenu] = useState<string | null>(null);
  const menuRef = useRef(menu);
  menuRef.current = menu;
  const drawerHistory = useRef(false);
  const menuHistory = useRef(false);
  // A history.back() is asynchronous; a new entry waits until it has landed.
  const pendingBack = useRef(false);
  const closeDrawer = () => {
    if (drawerHistory.current) { drawerHistory.current = false; pendingBack.current = true; history.back(); }
    else setSidebarOpen(false);
  };
  const closeMenu = () => {
    if (menuHistory.current) { menuHistory.current = false; pendingBack.current = true; history.back(); }
    else setMenu(null);
  };
  const closeCommandResult = () => {
    if (commandResultHistory.current) { commandResultHistory.current = false; pendingBack.current = true; history.back(); }
    else setCommandResult(null);
  };
  const toggleMenu = (name: string) => { if (menuRef.current === name) closeMenu(); else setMenu(name); };
  return { commandResult, setCommandResult, commandResultRef, commandResultHistory, sidebarOpen, setSidebarOpen,
    menu, setMenu, menuRef, drawerHistory, menuHistory, pendingBack, closeDrawer, closeMenu, closeCommandResult, toggleMenu };
}
export type DeskNavigationState = ReturnType<typeof useDeskNavigationState>;

export function useDeskBackNavigation(state: DeskNavigationState, historyPrefix = "agentBridgeDesk") {
  const { sidebarOpen, setSidebarOpen, menu, setMenu, commandResult, setCommandResult,
    drawerHistory, menuHistory, commandResultHistory, pendingBack } = state;
  // Android Back closes the open menu or sheet, then the drawer, before it leaves Desk.
  useEffect(() => {
    const settled = () => { pendingBack.current = false; };
    window.addEventListener("popstate", settled);
    return () => window.removeEventListener("popstate", settled);
  }, []);
  useBackEntry(sidebarOpen, historyPrefix + "Drawer", drawerHistory, pendingBack, () => setSidebarOpen(false));
  useBackEntry(menu !== null, historyPrefix + "Menu", menuHistory, pendingBack, () => setMenu(null));
  useBackEntry(Boolean(commandResult) && !(menu === "queue" && commandResult?.command === "/queue_mode"), historyPrefix + "CommandResult", commandResultHistory, pendingBack, () => setCommandResult(null));
}
