import type { OutwardReplyReference as DeskReplyReference } from "../../src/outwardReplyReferenceContract";
import { decodeReplyDraft, encodeReplyDraft, type ReplyDraftRecord } from "./replyDraft";

/** Device-local drafts; never persist attachment bytes or reply excerpts. */
export function createDeskDraftStore(workspaceId: string, replyDrafts: Map<string, ReplyDraftRecord>,
  onReplyChanged: (id: string, target: DeskReplyReference | undefined) => void) {
  // Drafts belong to the Workstream they are written for; "new" is the pre-Workstream draft.
  const draftKeyFor = (id: string) => `desk-draft:${workspaceId}:${id || "new"}`;
  const readDraft = (id: string) => { try { return localStorage.getItem(draftKeyFor(id)) || ""; } catch { return ""; } };
  const storeDraft = (id: string, value: string) => { try { if (value) localStorage.setItem(draftKeyFor(id), value); else localStorage.removeItem(draftKeyFor(id)); } catch { /* storage may be disabled */ } };
  const replyKeyFor = (id: string) => `${draftKeyFor(id)}:reply`;
  const readReplyDraft = (id: string): ReplyDraftRecord => {
    if (!id) return {};
    const key = replyKeyFor(id);
    const cached = replyDrafts.get(key);
    if (cached) return cached;
    try {
      const record = decodeReplyDraft(localStorage.getItem(key) || "{}");
      replyDrafts.set(key, record); return record;
    } catch { return {}; }
  };
  const storeReplyDraft = (id: string, record: ReplyDraftRecord) => {
    if (!id) return;
    const key = replyKeyFor(id);
    replyDrafts.set(key, record);
    try { if (record.target || record.operation) localStorage.setItem(key, encodeReplyDraft(record)); else localStorage.removeItem(key); } catch { /* storage may be disabled */ }
    onReplyChanged(id, record.target);
  };
  return { readDraft, storeDraft, replyKeyFor, readReplyDraft, storeReplyDraft };
}
