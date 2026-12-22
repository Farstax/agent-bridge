/** Durable owner for state that belongs to one transport conversation. */
export interface ConversationIdentity {
  readonly surfaceIdentity: string;
  readonly chatKey: string;
}

export function assertConversationIdentity(identity: ConversationIdentity): void {
  if (!identity.surfaceIdentity.trim()) throw new Error("conversation surfaceIdentity is required");
  if (!identity.chatKey.trim()) throw new Error("conversation chatKey is required");
}


export const nativeConversationId = (surface: string, chatKey: string): string =>
  "native:" + JSON.stringify([surface, chatKey]);

export const nativeConversationObservationKey = (id: string): string =>
  "collaboration-conversation:" + id;
