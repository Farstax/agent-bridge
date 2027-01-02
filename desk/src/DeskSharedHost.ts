import type { ComponentType, ReactNode } from "react";
import type { DeskNavigationState } from "./DeskNavigation";
import type { DeskHistoryPage, DeskTransportOptions } from "./transport";
import type { ReadingPosition } from "./readingPosition";
import type { ArtifactShareActionsComponent } from "./DeskAttachments";
import type { Workstream } from "./types";
import type { readinessNotice } from "./workstreamState";

export interface DeskAppProps {
  workspaceId: string;
  readingPositions: Map<string, ReadingPosition>;
  apiBaseHref: string;
  onSessionEnded: () => void;
  artifactShareActions?: ArtifactShareActionsComponent;
}

/** Presentation callbacks use the existing shared Workstream/submit owner.
 * The host owns its own optional setup UI and never changes Core authority. */
export interface DeskSetupActions {
  ready: boolean;
  hasVisibleDraft: boolean;
  reusableWorkstream(): string | undefined;
  hasStoredDraft(id: string): boolean;
  history(id: string): Promise<DeskHistoryPage>;
  createWorkstream(): Promise<string>;
  selectWorkstream(id: string): void;
  archiveWorkstream(id: string): Promise<void>;
  renameWorkstream(id: string, title: string): Promise<void>;
  perform<T>(work: () => Promise<T>, action: { doing: string; done: string }): Promise<T | undefined>;
  submit(id: string, text: string, operationId: string, contextId?: string): void;
}

export interface DeskHostSettingsContent {
  appearance: ReactNode;
  includesArchived?: boolean;
  workstreams(): Array<Omit<Workstream, "messages"> & { messages?: Workstream["messages"] }>;
  openWorkstream(id: string): Promise<void>;
  setup: DeskSetupActions;
}

export interface DeskHostUi {
  brandName?: string;
  transportOptions?: DeskTransportOptions;
  BrandMark?: ComponentType<{ welcome?: boolean }>;
  homeHref?: string;
  drawerLabel?: string;
  openDrawerLabel?: string;
  closeDrawerLabel?: string;
  setupPending?: boolean;
  settingsOpen: boolean;
  includeArchived?: boolean;
  closeSettings(): void;
  terminal?: { content: ReactNode };
  blockingPanel?(content: { hasSnapshot: boolean; refresh: () => void }): ReactNode;
  drawerContent?: ReactNode;
  settingsLinks: ReactNode;
  dialogs?: ReactNode;
  settings(content: DeskHostSettingsContent): ReactNode;
  inlineSetup?(content: { id: string; status: string; canContinue: boolean; submit(operationId: string, outcome: string): void }): ReactNode;
  welcomeCopy?: string;
  preset?: { label: string; prompt: string };
  readinessCopy?(notice: ReturnType<typeof readinessNotice>): Pick<ReturnType<typeof readinessNotice>, "title" | "body">;
  readinessAction?(notice: ReturnType<typeof readinessNotice>): ReactNode;
  recoveryAction?(errorCode: string): ReactNode;
}
export interface SharedDeskAppProps extends DeskAppProps {
  navigation: DeskNavigationState;
  host: DeskHostUi;
}
