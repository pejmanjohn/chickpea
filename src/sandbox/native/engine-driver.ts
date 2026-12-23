import type { spawn } from 'node:child_process';

import type { PrivateTurn } from '../../agents/native-practice.ts';
import type { EngineLaunch } from './daemon-protocol.ts';
import type { EngineId } from './engine-spec.ts';
import type { RequestPermit, WorkerExecution } from './practice-worker.ts';
import type { EngineTiming } from './engine-timing.ts';

export type { EngineId } from './engine-spec.ts';

/** Process-only inputs. No turn, restore data, tool callbacks or permit here. */
export interface DriverLaunch {
  /** Only an owner-managed blank may outlive the prediction window. */
  blank?: true;
  timing?: EngineTiming;
  binary: string;
  home: string;
  placeholder: string;
  maxModelRequests: number;
  uid: number;
  gid: number;
  caFile: string;
  sweep(): boolean;
  signal?: AbortSignal;
  /** Test fixtures only. */
  fixtureMessagesUrl?: string;
  spawn?: typeof spawn;
  verify?: (pid: number) => Promise<void>;
}

export type DriverTurn = PrivateTurn & { requestPermit: RequestPermit };

export interface EngineRun {
  readonly result: Promise<string>;
  stop(): Promise<boolean>;
  erase(): Promise<void>;
  retool(reads: PrivateTurn['reads']): void;
}

export interface PreparedProcess {
  readonly state: 'parked' | 'claimed' | 'disposed';
  verifyParked(): Promise<number>;
  /** Synchronously consumes the handle. Throws unless still parked. */
  claim(turn: DriverTurn): EngineRun;
  /** Stops and erases an unused process. A claimed process belongs to its run. */
  dispose(): Promise<void>;
}

export interface EngineDriver<Id extends string = EngineId> {
  readonly id: Id;
  coldRestore?(launch: DriverLaunch & EngineLaunch): WorkerExecution;
  prepare(launch: DriverLaunch): Promise<PreparedProcess>;
}
