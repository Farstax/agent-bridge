type DeskIconName = "reply" | "copy" | "check" | "expand" | "close" | "paperclip" | "schedule";
export function DeskIcon({ name }: { name: DeskIconName }) {
  return <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    {name === "copy" ? <><rect x="8" y="8" width="12" height="12" rx="2" /><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" /></> :
      name === "reply" ? <path d="M9 10l-5 5 5 5M4 15h10a6 6 0 0 0 6-6v-1" /> :
      name === "check" ? <path d="M5 12l4 4L19 6" /> :
      name === "expand" ? <path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5" /> :
      name === "schedule" ? <><rect x="3" y="5" width="18" height="16" rx="2" /><path d="M7 3v4m10-4v4M3 10h18m-9 3v3l2 1" /></> :
      name === "paperclip" ? <path d="m21.4 11.1-8.5 8.5a6 6 0 0 1-8.5-8.5l9.2-9.2a4 4 0 0 1 5.7 5.7l-9.2 9.2a2 2 0 0 1-2.8-2.8l8.5-8.5" /> :
        <path d="M5 5l14 14M19 5L5 19" />}
  </svg>;
}
