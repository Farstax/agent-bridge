import React, { useEffect, useRef, useState } from "react";
import type { DeskCommand } from "./types";

export function trapTab(event: React.KeyboardEvent<HTMLElement>) {
  if (event.key !== "Tab") return;
  const focusable = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex]:not([tabindex='-1'])"))
    .filter((element) => {
      const closed = element.closest("details:not([open])");
      return !closed || closed.firstElementChild?.contains(element);
    });
  if (!focusable.length) { event.preventDefault(); return; }
  const first = focusable[0], last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
  else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
}

/** Focuses the first control on open and gives focus back on close. */
function useFocusReturn(container: React.RefObject<HTMLElement | null>) {
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    container.current?.querySelector<HTMLElement>("input, button:not(:disabled)")?.focus();
    return () => { if (previous?.isConnected) previous.focus(); };
  }, []);
}

/** Workspace Settings stays mounted over the chat. */
export function SettingsPanel({ onClose, title = "Workspace Settings", backLabel = "Back to chat", children }: { onClose: () => void; title?: string; backLabel?: string; children: React.ReactNode }) {
  const panel = useRef<HTMLElement>(null);
  useFocusReturn(panel);
  // Re-establish focus when navigating between the settings index and a section.
  useEffect(() => { panel.current?.querySelector<HTMLElement>(".settings-panel header button")?.focus(); }, [title]);
  return <section ref={panel} className="settings-panel" role="dialog" aria-modal="true" aria-labelledby="settings-heading" onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } trapTab(event); }}>
    <header><button type="button" className="icon-button" aria-label={backLabel} onClick={onClose}>‹</button><h1 id="settings-heading">{title}</h1><span className="header-spacer" aria-hidden="true" /></header>
    <div className="settings-body">{children}</div>
  </section>;
}

export function MenuList({ children }: { children: React.ReactNode }) {
  const menu = useRef<HTMLDivElement>(null);
  useFocusReturn(menu);
  return <div ref={menu} className="actions-menu" role="menu" onKeyDown={trapTab}>{children}</div>;
}

export function NamePrompt({ label, initial = "", submitLabel, onSubmit, onCancel, busy = false, error = "", maxLength = 120 }: { label: string; initial?: string; submitLabel: string; onSubmit: (title: string) => void; onCancel: () => void; busy?: boolean; error?: string; maxLength?: number }) {
  const [title, setTitle] = useState(initial);
  const form = useRef<HTMLFormElement>(null);
  useFocusReturn(form);
  return <div className="palette-backdrop" role="presentation" onClick={(event) => { if (event.target === event.currentTarget) onCancel(); }}>
    <form ref={form} className="name-prompt" role="dialog" aria-modal="true" aria-label={label} onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); onCancel(); } trapTab(event); }} onSubmit={(event) => { event.preventDefault(); if (title.trim()) onSubmit(title.trim()); }}>
      <label htmlFor="workstream-name">{label}</label>
      <input id="workstream-name" value={title} required maxLength={maxLength} disabled={busy} placeholder="For example: Fix checkout bug" onChange={(event) => setTitle(event.target.value)} />
      {error && <p role="alert" className="personality-error">{error}</p>}
      <div className="name-prompt-actions"><button type="button" className="secondary" disabled={busy} onClick={onCancel}>Cancel</button><button type="submit" className="primary" disabled={busy}>{submitLabel}</button></div>
    </form>
  </div>;
}

/** Bottom-anchored sheet; tap outside, Escape, Back or a downward swipe closes it. */
export function ActionSheet({ label, onClose, children }: { label: string; onClose: () => void; children: React.ReactNode }) {
  const sheet = useRef<HTMLElement>(null);
  const touchY = useRef(0);
  useFocusReturn(sheet);
  return <div className="sheet-backdrop" role="presentation" onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <section ref={sheet} className="action-sheet" role="dialog" aria-modal="true" aria-label={label}
      onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } trapTab(event); }}
      onTouchStart={(event) => { touchY.current = event.touches[0].clientY; }}
      onTouchEnd={(event) => { if (event.changedTouches[0].clientY - touchY.current > 60) onClose(); }}>
      <span className="sheet-handle" aria-hidden="true" />
      {children}
    </section>
  </div>;
}

export function SheetItem({ icon, label, detail, disabled, danger, onClick }: { icon: string; label: string; detail?: string; disabled?: boolean; danger?: boolean; onClick: () => void }) {
  return <button type="button" className={`sheet-item ${danger ? "sheet-danger" : ""}`} disabled={disabled} title={disabled ? detail : undefined} onClick={onClick}>
    <span className="sheet-icon" aria-hidden="true">{icon}</span><span className="sheet-label">{label}{detail && <small>{detail}</small>}</span>
  </button>;
}

export function CommandPalette({ commands, onChoose, onDismiss }: { commands: DeskCommand[]; onChoose: (command: string) => void; onDismiss: () => void }) {
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const dialog = useRef<HTMLElement>(null);
  const filtered = commands.filter((item) => `${item.name} ${item.description}`.toLowerCase().includes(query.toLowerCase()));
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    input.current?.focus();
    return () => previous?.focus();
  }, []);
  return <div className="palette-backdrop" role="presentation" onClick={(event) => { if (event.target === event.currentTarget) onDismiss(); }}>
    <section ref={dialog} className="command-palette" role="dialog" aria-modal="true" aria-label="Commands" onKeyDown={trapTab}>
      <label className="sr-only" htmlFor="command-search">Search commands</label>
      <div className="palette-search"><span>/</span><input id="command-search" ref={input} value={query} placeholder="Search commands…" onChange={(event) => { setQuery(event.target.value); setIndex(0); }} onKeyDown={(event) => {
        if (event.key === "Escape") onDismiss();
        if (event.key === "ArrowDown") { event.preventDefault(); setIndex((value) => Math.min(value + 1, filtered.length - 1)); }
        if (event.key === "ArrowUp") { event.preventDefault(); setIndex((value) => Math.max(value - 1, 0)); }
        if (event.key === "Enter" && filtered[index]?.available) onChoose(filtered[index].name);
      }} /></div>
      <div className="command-list" role="listbox">{filtered.map((item, itemIndex) => <button key={item.name} type="button" role="option" aria-selected={index === itemIndex} disabled={!item.available} title={item.disabledReason} onMouseEnter={() => setIndex(itemIndex)} onClick={() => onChoose(item.name)}><code>{item.name}</code><span>{item.description}</span>{!item.available && <small>{item.disabledReason}</small>}</button>)}{filtered.length === 0 && <p className="empty-search">No matching commands</p>}</div>
      <footer><span>↑↓ to navigate</span><span>Enter to select · Esc to close</span></footer>
    </section>
  </div>;
}
