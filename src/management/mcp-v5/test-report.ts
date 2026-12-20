/**
 * show_test_report: the report card of a test drive, called after each round
 * with every question asked so far, so each call is the whole report and the
 * card keeps nothing between them. The model sends each run's token and its
 * own verdict; Chickpea fills in the question and the Agent's answer from its
 * own records of the caller's runs, so the card shows what the Agent really
 * said, and puts them in the result, since a run can be read for an hour only
 * and a reopened chat draws from the result. A run already past that hour
 * draws its row without them. The verdicts, notes and changes go back in the
 * result and nowhere else. Loaded at a call.
 */
import type { z } from 'zod';

import { ManagementError } from '../types.ts';
import type { TestRunResult } from '../test-run-types.ts';
import { fail, fiveZeroCode } from './conventions.ts';
import { agentAvatar, type FiveZeroDeps } from './reads.ts';
import type * as schemas from './schemas.ts';
import { testRunStore } from './test-runs.ts';

type Input = z.infer<typeof schemas.showTestReportInput>;
type Output = z.infer<typeof schemas.showTestReportOutput>;

/** The longest question a row shows: one line, cut. */
const QUESTION_CHARS = 300;
/** What a row's verdict chip, its earlier verdicts, a line, and the summary show; the tool takes more. */
const VERDICT_CHARS = 40;
const TRAIL_CHARS = 100;
const LINE_CHARS = 160;
const SUMMARY_CHARS = 200;

function comparisonWarning(saved: TestRunResult, draft: TestRunResult): string | undefined {
  if (!saved.comparisonDigest || saved.comparisonDigest !== draft.comparisonDigest ||
      saved.ran?.effort !== draft.ran?.effort || saved.ran?.memory !== draft.ran?.memory ||
      JSON.stringify(saved.available) !== JSON.stringify(draft.available)) {
    return 'The practice settings or available tools changed. Check them before judging the edit.';
  }
  if ([saved, draft].some(run => run.replyTruncated || run.moreSteps ||
      run.steps?.some(step => step.result?.truncated || step.input?.endsWith('…')))) {
    return 'Part of an answer or its steps is missing. Review the evidence before saving.';
  }
  for (const step of draft.steps ?? []) {
    if (step.kind === 'tool' && saved.steps?.some(old => old.kind === 'tool' && old.tool === step.tool &&
        old.service === step.service && old.input === step.input &&
        (old.result?.data !== step.result?.data || old.outcome !== step.outcome))) {
      return 'The same lookup returned different evidence. The edit alone may not explain the answer.';
    }
  }
}

export async function showTestReport(deps: FiveZeroDeps, input: Input, cardHost: boolean): Promise<Output> {
  const store = await testRunStore(deps);
  const context = await deps.context();
  const { agent, stores } = await deps.service.agentReader(context, input.agentId).catch((error: unknown) => {
    if (error instanceof ManagementError && ['not_found', 'not_allowed'].includes(fiveZeroCode(error.code))) {
      fail('not_found', 'That Agent is gone, or you can\'t change it.');
    }
    throw error;
  });
  const who = { organizationId: context.organizationId, actorMembershipId: context.membershipId };
  const views = await Promise.all(input.runs.map(({ runToken }) => store.observe({ ...who, runToken })));
  // A run gone past its hour draws without its question and answer; of the others, the first refused is the one named.
  const settled = views.map((view, index) => {
    const question = `question ${index + 1}`;
    const { runToken } = input.runs[index]!;
    if (!view) return null;
    if (view.agentId !== agent.id) {
      fail('invalid_input', `The practice run for ${question} is of another Agent.`, {
        nextStep: `runToken ${runToken} (${question}) is not a practice run of this Agent. Send only this Agent's runTokens.`,
      });
    }
    if (view.status !== 'answered' && view.status !== 'failed') {
      fail('in_progress', `The practice run for ${question} is still answering.`, {
        nextStep: `Call get_practice_run with runToken ${runToken} until it is answered, then call show_test_report again.`,
      });
    }
    return view;
  });
  const saved = await Promise.all(input.runs.map(async ({ savedRunToken }, index) => {
    if (!savedRunToken) return;
    const draft = settled[index];
    const baseline = await store.observe({ ...who, runToken: savedRunToken });
    if (!draft?.result?.ran?.draftId || !draft.result.reply || draft.status !== 'answered' || baseline?.status !== 'answered' ||
        baseline.agentId !== agent.id || baseline.turn !== 1 || baseline.question !== draft.question ||
        baseline.result?.ran?.draftId || baseline.result?.ran?.agentVersion !== draft.result.ran.agentVersion ||
        baseline.result.ran.model !== draft.result.ran.model || !baseline.result.reply) {
      fail('invalid_input', 'Pair a completed draft with a readable first answer from the same saved Agent, version, model and question.');
    }
    return { reply: baseline.result.reply, warning: comparisonWarning(baseline.result, draft.result) };
  }));
  // A run from before practice runs kept their question asked the Agent's first one.
  const firstAsk = settled.some((view) => view?.question === null) ? await stores.config.getAgentFirstAsk?.(agent.id) : undefined;
  const handle = agent.slackPresence?.normalizedHandle || undefined;
  const gone = settled.flatMap((view, index) => view ? [] : [index + 1]);
  // While testing goes on, a client without the card hears one line a round, and the results once, with the last call.
  const testing = input.round !== undefined && input.final !== true;
  return {
    agent: { agentId: agent.id, name: agent.name, ...(handle ? { handle } : {}), ...agentAvatar(deps, agent) },
    // The model's words are cut to what the card shows, so a few characters over never refuses the report.
    runs: input.runs.map(({ verdict, note, before }, index) => {
      const view = settled[index];
      const pair = saved[index];
      const reason = pair?.warning ?? note;
      const earlier = pair ? undefined : before;
      return {
        question: view ? shortLine((view.result?.ran?.draftId ? 'Draft · ' : '') + (view.question ?? firstAsk ?? '')) : '',
        verdict: pair?.warning ? 'Inconclusive' : clip(verdict, VERDICT_CHARS),
        ...(reason ? { note: clip(reason, LINE_CHARS) } : {}),
        ...(earlier ? { before: clip(earlier, TRAIL_CHARS) } : {}),
        ...(view ? {} : { gone: true as const }),
      };
    }),
    summary: clip(input.summary, SUMMARY_CHARS),
    ...(input.next ? { next: clip(input.next, LINE_CHARS) } : {}),
    ...(input.round !== undefined ? { round: input.round } : {}),
    ...(input.changes?.length
      ? {
          changes: input.changes.map(({ what, why, effect }) => ({
            what: clip(what, LINE_CHARS),
            why: clip(why, LINE_CHARS),
            ...(effect ? { effect: clip(effect, TRAIL_CHARS) } : {}),
          })),
        }
      : {}),
    ...(input.final ? { final: true as const } : {}),
    answers: settled.map((view, index) => {
      if (view?.status !== 'answered' || !view.result?.reply) return null;
      const pair = saved[index];
      return pair ? `Saved\n${pair.reply}\n\nDraft\n${view.result.reply}` : view.result.reply;
    }),
    nextStep: [
      cardHost
        ? 'The card shows the person this report, and each answer when they open its row. Don\'t repeat it in your reply. It needs no press, so carry on.'
        : testing
          ? 'This client draws no card, so tell the person this round in one line. With the last report, sent with final, give the results: each question with your verdict and note.'
          : 'This client draws no card, so give the person the results in your reply: each question with your verdict and note.',
      gone.length ? `${goneLine(gone)} Practice runs can be read for an hour after they end.` : undefined,
    ].filter(Boolean).join(' '),
  };
}

/** Which rows were drawn without their run, by question number. */
function goneLine(numbers: number[]): string {
  const named = numbers.length === 1 ? `question ${numbers[0]}` : `questions ${numbers.slice(0, -1).join(', ')} and ${numbers.at(-1)}`;
  return `The practice ${numbers.length === 1 ? 'run' : 'runs'} for ${named} can no longer be read, so the card shows ${numbers.length === 1 ? 'its row' : 'their rows'} without the question or answer.`;
}

function shortLine(text: string): string {
  return clip(text, QUESTION_CHARS);
}

/** One line of at most `max` characters, cut with an ellipsis. */
function clip(text: string, max: number): string {
  const line = text.replace(/\s+/g, ' ').trim();
  // A cut never leaves half an emoji: not the first half of a surrogate pair, nor a joiner with nothing after it.
  return line.length > max ? `${line.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '').replace(/\u200D$/, '').trimEnd()}…` : line;
}
