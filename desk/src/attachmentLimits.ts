import { MAX_FILES as MAX_ATTACHMENT_COUNT, MAX_FILE_BYTES as MAX_ATTACHMENT_BYTES,
  MAX_TOTAL_BYTES as MAX_ATTACHMENT_TOTAL_BYTES } from "../../src/outwardAttachmentMetadata.js";

export { MAX_ATTACHMENT_COUNT, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENT_TOTAL_BYTES };

const allowedFiles = /\.(txt|md|markdown|json|csv|log|xml|yaml|yml|toml|js|jsx|ts|tsx|py|go|rs|java|c|h|cpp|sh|sql|html|css|png|jpe?g|pdf)$/i;

export function addValidAttachments(existing: File[], incoming: File[]): { files: File[]; error: string | null } {
  const files = [...existing];
  let totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  const rejected = { type: 0, size: 0, count: 0, total: 0 };
  for (const file of incoming) {
    if (!allowedFiles.test(file.name)) rejected.type += 1;
    else if (file.size > MAX_ATTACHMENT_BYTES) rejected.size += 1;
    else if (files.length >= MAX_ATTACHMENT_COUNT) rejected.count += 1;
    else if (totalBytes + file.size > MAX_ATTACHMENT_TOTAL_BYTES) rejected.total += 1;
    else { files.push(file); totalBytes += file.size; }
  }
  const rejectedCount = rejected.type + rejected.size + rejected.count + rejected.total;
  if (!rejectedCount) return { files, error: null };
  const reasons = [
    rejected.type && `${rejected.type} unsupported file type(s)`,
    rejected.size && `${rejected.size} over 16 MiB per file`,
    rejected.count && `${rejected.count} over the 16-file limit`,
    rejected.total && `${rejected.total} over the 32 MiB combined limit`,
  ].filter(Boolean).join("; ");
  const addedCount = files.length - existing.length;
  return {
    files,
    error: `${rejectedCount} of ${incoming.length} selected file(s) not added: ${reasons}. ${addedCount} added. Try smaller files or send the remaining files separately.`,
  };
}
