/** Display-only time formatting. SQLite's UTC CURRENT_TIMESTAMP has no timezone suffix. */
export function parseMessageDate(createdAt: string): Date | null {
  if (!createdAt) return null;
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(createdAt)
    ? createdAt.replace(" ", "T") + "Z" : createdAt;
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) ? date : null;
}

export function messageDayKey(createdAt: string): string | null {
  const date = parseMessageDate(createdAt);
  if (!date) return null;
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].join("-");
}

const timeFormatter = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const dateFormatter = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric" });

export function formatMessageTime(createdAt: string): string | null {
  const date = parseMessageDate(createdAt);
  return date ? timeFormatter.format(date) : null;
}

export function formatMessageDate(createdAt: string, now = new Date()): string | null {
  const date = parseMessageDate(createdAt);
  if (!date) return null;
  const day = messageDayKey(createdAt);
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const key = (value: Date) => [value.getFullYear(), value.getMonth() + 1, value.getDate()].join("-");
  if (day === key(today)) return "Today";
  if (day === key(yesterday)) return "Yesterday";
  return dateFormatter.format(date);
}

const activityDateFormatter = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });
// Two-digit year: a full one squeezes the title out of a 320px Workstream menu.
const activityYearFormatter = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "2-digit" });

/** Compact Workstream activity label, using the same local-day rules as messages. */
export function formatActivityTime(updatedAt: string, now = new Date()): string | null {
  const date = parseMessageDate(updatedAt);
  if (!date) return null;
  const day = formatMessageDate(updatedAt, now);
  if (day === "Today") return formatMessageTime(updatedAt);
  if (day === "Yesterday") return day;
  return (date.getFullYear() === now.getFullYear() ? activityDateFormatter : activityYearFormatter).format(date);
}
