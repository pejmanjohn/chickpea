import type { SlackPublicContextEntry } from '../config/types.ts';
import type { RoutineStore } from '../routines/types.ts';
import type { CardSetScope } from '../slack/ui/surface-store.ts';
import type { UiSurfaceRecord } from '../slack/ui/surface.ts';
import type { UsageOperationDetail, UsageStore } from '../usage/types.ts';

/** What one run was billed, net of anything credited back. */
export interface RunCharge {
  /** Millionths of a US dollar. */
  micros: number;
}

/**
 * What run history reads (management/mcp-v5/run-history.ts). It decides who
 * sees what itself; these only read. None of them reads a run's raw tool
 * results, the ledger's copy of a message, or a Help-improve copy.
 */
export interface RunHistorySources {
  /** `getRunSteps`: the write steps a run's tracker kept, by its operation; names and enums only, never an input or a result. */
  usage: Pick<UsageStore, 'listOperations' | 'getOperation' | 'summarize' | 'getRunSteps'>;
  /**
   * Whether each ledger run's conversation was public when it ran, as Admin's
   * Usage page reads it (`WorkStore.getRunVisibilities`): at most 100 a call.
   * A run with no ledger row is missing from the map.
   */
  runVisibilities(runIds: readonly string[]): Promise<ReadonlyMap<string, boolean>>;
  /** One thread's rows in the thread record, which applies Slack's edits and deletions. */
  threadRecord(workspaceId: string, channelId: string, rootTs: string): Promise<SlackPublicContextEntry[]>;
  /**
   * Where a schedule run posted, from the schedule's own run record, or
   * undefined when that record names no post. For a Channel schedule run with
   * no ledger row (Cloud), this is the record that it posted into its
   * Channel; with no post, its schedule's Channel stands in.
   */
  schedulePost(routineRunId: string): Promise<{ channelId: string; messageTs: string } | undefined>;
  /** Whether an outside event started this routine run. No schedule history shows one. */
  startedByEvent(routineRunId: string): Promise<boolean>;
  /**
   * What a run left in Slack: the cards, question, next steps or form it
   * posted, with each press and outcome on them. By the run's TurnJob id
   * (`turnSurfaces`), by the Slack message they ride in (`messageSurfaces`),
   * or those in an Agent's thread (`threadSurfaces`), the newest, or with
   * `pressedBy` only the ones a press under that TurnJob id settled, however
   * old. Settled surfaces stay about 37 days.
   */
  turnSurfaces(turnJobId: string): Promise<UiSurfaceRecord[]>;
  messageSurfaces(workspaceId: string, channelId: string, messageTs: string): Promise<UiSurfaceRecord[]>;
  threadSurfaces(scope: CardSetScope, pressedBy?: string): Promise<UiSurfaceRecord[]>;
  /**
   * For list_schedule_runs: a schedule, its runs, and the results of one of
   * its report dates. Run history reads the schedule too, for where a run
   * that posted nothing was set to post.
   */
  schedules: Pick<RoutineStore, 'getRoutine' | 'listRuns' | 'listReportDateDeliveries'>;
  /**
   * What the bill says each run cost, where this deployment has one to read;
   * undefined where it has none, so a list price estimate stands in. A run
   * the bill was read for and names no row of was billed nothing, and is 0
   * here; a run missing from the map shows no amount.
   */
  charges(items: readonly UsageOperationDetail[]): Promise<ReadonlyMap<string, RunCharge> | undefined>;
  /**
   * The secret run handles are sealed with, and the installation it is
   * derived for. Undefined where this deployment signs nobody in.
   */
  handleSecret(): Promise<{ secret: string; installationId: string } | undefined>;
}
