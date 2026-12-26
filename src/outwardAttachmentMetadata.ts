/** Bounded display metadata derived from accepted embedded ACP payloads. */
export const MAX_FILES = 16;
export const MAX_FILE_BYTES = 16 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 32 * 1024 * 1024;

export interface OutwardAttachmentMetadata {
  name: string;
  mimeType: string;
  size: number;
}

/** Keep only the metadata shape. Missing or invalid historical evidence stays absent. */
export function projectOutwardAttachmentMetadata(value: unknown): OutwardAttachmentMetadata[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_FILES) return undefined;
  const result: OutwardAttachmentMetadata[] = [];
  let total = 0;
  for (const item of value) {
    if (!item || typeof item !== "object" || typeof item.name !== "string" ||
        item.name.length > 96 || !/^[A-Za-z0-9_ -][A-Za-z0-9._ -]*$/.test(item.name) ||
        typeof item.mimeType !== "string" || item.mimeType.length > 80 ||
        !/^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/.test(item.mimeType) ||
        !Number.isSafeInteger(item.size) || item.size < 0 || item.size > MAX_FILE_BYTES) return undefined;
    total += item.size;
    if (total > MAX_TOTAL_BYTES) return undefined;
    result.push({ name: item.name, mimeType: item.mimeType, size: item.size });
  }
  return result;
}
