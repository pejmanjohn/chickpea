import type { SlackAgentCreationTerminalIntent } from './agent-creation-terminal.ts';
import type { SlackArtifactReceipt } from './artifact-receipts.ts';
import type { CodingWorkerUsageRecord } from './coding-worker-run.ts';
import type { FrontDeskHandoff } from './front-desk.ts';
import type { SlackMemoryUpdate } from './memory-update-terminal.ts';
import type { SlackTablePresentation } from './table-presentation.ts';
import type { DisplaySurfaceSpec } from './ui/surface.ts';

/**
 * The coordinator owns admission and delivery. A driver executes or resumes
 * one admitted turn using its own checkpoint format. Stop addresses that
 * same execution independently of a live observer.
 */
export interface TurnDriver<Input extends TurnDriverInput, Target> {
  readonly execute: (input: Input) => Promise<AgentDispatchResult>;
  readonly stop: (target: Target) => Promise<void>;
}

export interface TurnDriverInput {
  message: string;
  turnId: string;
  conversationKey: string;
  requestedModel: string | null;
  /** Recheck admission immediately before each send, including recovery. */
  dispatchAllowed?: () => Promise<boolean>;
  /** Signals the first dispatch attempt. Must not throw. */
  onDispatchSent?: () => void;
  /**
   * Ends this observation only. Retain the receipt for reattachment.
   * Stopping the underlying turn is a separate operation.
   */
  observationSignal?: AbortSignal;
  /** Called once the durable receipt exists and observation is about to begin. */
  onObservationStarted?: () => void;
  /**
   * Called once the reply is seen completed, with its result, as its
   * settlement record starts and before this call returns. Must not throw.
   */
  onSettlementObserved?: (result: AgentDispatchResult) => void;
}

export type AgentUsageCompleteness = 'complete' | 'partial' | 'not_reported';

export interface AgentReportedUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  cacheWrite1hTokens?: number | null;
  totalTokens: number | null;
}

export interface AgentReturnedModel {
  provider: string;
  id: string;
}

export interface AgentDispatchResult {
  text: string;
  tablePresentations?: SlackTablePresentation[];
  /**
   * Display components from this attempt's reply. Never in the settlement
   * checkpoint (its parse is strict across versions); the executor stores them
   * with the turn's surfaces before delivery, and a replay reads them there.
   */
  displayComponents?: DisplaySurfaceSpec[];
  /** Host-staged files to publish with the final reply; never model-authored. */
  artifacts?: SlackArtifactReceipt[];
  agentCreationTerminal?: SlackAgentCreationTerminalIntent;
  memoryUpdate?: SlackMemoryUpdate;
  /** The front desk handed the person's message on; `text` is then the host's line for it. */
  frontDeskHandoff?: FrontDeskHandoff;
  /** The coding model a coding worker ran on this response; names it in the footer. */
  codingModel?: string;
  /** Each coding worker's own model usage this response, recorded beside the Agent's. */
  codingWorkerUsage?: CodingWorkerUsageRecord[];
  requestedModel: string | null;
  returnedModel: AgentReturnedModel | null;
  reportedUsage: AgentReportedUsage | null;
  usageCompleteness: AgentUsageCompleteness;
  flueSubmissionRef?: string | null;
  /**
   * Whether the Agent opened a coding workspace, read from this attempt's own
   * reply. Never persisted with the settlement, so a replayed settlement
   * leaves it undefined (unknown).
   */
  codingWorkspaceOpened?: boolean;
  /**
   * Whether a management tool that can ask for a key ran, read from this
   * attempt's own reply. Never persisted with the settlement, so a replayed
   * settlement leaves it undefined (unknown).
   */
  keySetupToolRan?: boolean;
}
