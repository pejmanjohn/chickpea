import { CHICKPEA_SLACK_AGENT_NAME } from '../../src/agents/names.ts';
import { closeNodeStateStores, getSlackStateStore } from '../../src/config/state-backend.ts';
import type { RunnerTurnJobView } from '../../src/slack/turn-jobs.ts';
import { createWorkModelInvocationInterceptor } from '../../src/work/model-invocation.ts';
import { withEnv } from './env.ts';

export const activeBatchJob = { status: 'pending', job: { id: 'job' } } as RunnerTurnJobView;

export function withBatchTurn<T>(
  run: () => Promise<T>, read: (id: string) => Promise<RunnerTurnJobView> = async () => activeBatchJob,
  agentName: string = CHICKPEA_SLACK_AGENT_NAME,
) {
  return withEnv({ TAG_DB_PATH: ':memory:', SLACK_STATE_DB_PATH: ':memory:' }, async () => {
    const work = createWorkModelInvocationInterceptor({
      resolveTarget: async () => ({ generation: 'g1', instanceId: 'instance_batch', turnJobId: 'job' }),
    });
    try {
      getSlackStateStore().turnJobView = read;
      return await work({ type: 'agent', operationKind: 'prompt', operationId: 'batch' },
        { agentName, instanceId: 'instance_batch', submissionId: 'submission_batch' }, run);
    } finally {
      closeNodeStateStores();
    }
  });
}
