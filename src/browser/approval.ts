/**
 * Data-changing browser steps on a login granted `act`: held as a pending
 * action until the person replies "approve" in the Slack thread, then taken
 * once by the turn that reply starts. Form-filling steps before the held one
 * are kept so the approved turn, which runs in a new browser session, can
 * replay them first.
 */
import { errorFacts, errorKind } from '../observability/error-facts.ts';
import type { FlueLogger } from '@flue/runtime';

import { artifactFilename } from '../sandbox/artifact-tool.ts';
import type { SettingsStore } from '../config/settings-store.ts';
import {
  BrowserActionError,
  claimApprovedBrowserAction,
  createBrowserAction,
  MAX_BROWSER_FORM_STEPS,
  sweepBrowserActions,
  type BrowserActionRecord,
  type BrowserActionScope,
  type BrowserFormStep,
} from './actions.ts';
import {
  classifyGrantedLogin,
  requireOpenPage,
  websiteLoginMatchesUrl,
  type BrowserLoginBinder,
  type BrowserWebsiteLogin,
} from './binding.ts';
import {
  BROWSER_APPROVAL_HOLDS_SECRET_MESSAGE,
  BROWSER_APPROVAL_INSTRUCTION,
  BROWSER_DATA_CHANGE_REFUSAL,
  BROWSER_HANDED_OFF_MESSAGE,
  BROWSER_NO_APPROVER_MESSAGE,
  BROWSER_NO_PAGE_MESSAGE,
  BROWSER_PAGE_CHANGED_MESSAGE,
  browserApprovalScreenshotWithheldNote,
  browserApprovedStepFailedMessage,
  browserCheckOnlyRefusal,
} from './messages.ts';
import { keyDefinition } from './keys.ts';
import type { BrowserAction, BrowserPage, ElementRef, PageInfo } from './page.ts';
import { RedactionBudget } from './redaction-budget.ts';
import type { BrowserTurnSession } from './turn-session.ts';

/**
 * Approval for data-changing steps on logins that allow actions: the Slack
 * conversation, Agent, and person this turn answers, and where pending
 * actions are stored. Absent (a scheduled run), such steps are refused.
 */
export interface BrowserApprovalOptions {
  scope: BrowserActionScope;
  /** The Slack message this turn answers; an approval is bound to it. */
  messageTs: string;
  settings: () => Promise<SettingsStore>;
  /** Called once a step is waiting for the person's reply. */
  onAwaitingApproval?: () => void;
}

/** The step the model asked for, as browser_act received it. */
export interface BrowserStepInput {
  ref: string;
  action: BrowserAction;
  text?: string | undefined;
  key?: string | undefined;
  submit?: boolean | undefined;
}

/** The page as the tools report it: redacted and capped. */
export interface BrowserPageReport {
  url: string;
  title: string;
  snapshot: string;
  truncated: boolean;
}

/** Pending records are swept only once the index holds more than this many. */
const SWEEP_MIN_INDEX = 8;
/**
 * A reopened page keeps rendering after load, so an element recorded at
 * asking time is looked for again a few times before the page is called
 * changed.
 */
const ELEMENT_SETTLE_ATTEMPTS = 4;
const ELEMENT_SETTLE_MS = 1500;
const FORM_STEP_ROLES = new Set(['checkbox', 'radio', 'switch', 'option', 'tab', 'combobox', 'menuitemcheckbox', 'menuitemradio']);

function quoted(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return `"${clean.length > max ? `${clean.slice(0, max)}…` : clean}"`;
}

/** Plain words for a step, such as `click "Confirm change"` or `press Enter`. */
export function describeBrowserAction(
  target: Pick<ElementRef, 'role' | 'name'>,
  action: BrowserAction,
  options: { text?: string | undefined; key?: string | undefined; submit?: boolean | undefined } = {},
): string {
  const element = target.name ? quoted(target.name, 80) : `the ${target.role || 'element'}`;
  switch (action) {
    case 'click': return `click ${element}`;
    case 'type': {
      const typed = options.text ? `type ${quoted(options.text, 60)} into ${element}` : `type into ${element}`;
      return options.submit ? `${typed} and press Enter` : typed;
    }
    case 'press': return `press ${options.key ?? 'a key'}`;
    case 'select': return options.text ? `choose ${quoted(options.text, 60)} in ${element}` : `choose an option in ${element}`;
    case 'clear': return `clear ${element}`;
    default: return `${action} ${element}`;
  }
}

/** Which of the refs sharing `target`'s role and name it is, in snapshot order. */
export function occurrenceOf(page: BrowserPage, ref: string, target: ElementRef): number {
  let count = 0;
  for (const [id, candidate] of page.refs) {
    if (id === ref) return count;
    if (candidate.role === target.role && candidate.name === target.name) count += 1;
  }
  return count;
}

/** Find an element again by role, name, and occurrence in the latest snapshot. */
export function findRef(page: BrowserPage, step: Pick<BrowserFormStep, 'role' | 'name' | 'occurrence'>): string | undefined {
  const matches = [...page.refs].filter(([, target]) => target.role === step.role && target.name === step.name);
  return (matches[step.occurrence] ?? (matches.length === 1 ? matches[0] : undefined))?.[0];
}

/** The replayable form step a non-data-changing action is, if any. */
export function formStepFor(page: BrowserPage, data: BrowserStepInput): BrowserFormStep | undefined {
  const target = page.refs.get(data.ref);
  if (!target) return undefined;
  const fills = data.action === 'type' || data.action === 'select' || data.action === 'clear' ||
    (data.action === 'click' && FORM_STEP_ROLES.has(target.role));
  if (!fills) return undefined;
  return {
    role: target.role,
    name: target.name,
    occurrence: occurrenceOf(page, data.ref, target),
    action: data.action,
    ...(data.text === undefined ? {} : { text: data.text }),
  };
}

/**
 * Form-filling steps taken on the current page, replayed before an approved
 * action because approval continues in a new browser session.
 */
export class BrowserFormSteps {
  #steps: BrowserFormStep[] = [];
  #url = '';

  /** Start over on `url`: a page was opened, navigated, submitted, or an approved step was taken. */
  reset(url: string): void {
    this.#steps = [];
    this.#url = url;
  }

  /**
   * Note a step's outcome: a field filled without leaving the page is kept;
   * a navigation or a submit starts over.
   */
  track(input: { step: BrowserFormStep | undefined; before: string; after: string; submitted: boolean }): void {
    if (input.step && input.after === input.before && !input.submitted) {
      if (input.before !== this.#url) this.reset(input.before);
      this.#steps = [...this.#steps, input.step].slice(-MAX_BROWSER_FORM_STEPS);
    } else if (input.after !== this.#url || input.submitted) {
      this.reset(input.after);
    }
  }

  /** The steps to replay before a step on `url`, if any were taken there. */
  preludeFor(url: string): BrowserFormStep[] | undefined {
    return this.#url === url && this.#steps.length ? this.#steps : undefined;
  }
}

/** Whether any string in `value`, at any depth, passes `test`. */
function someString(value: unknown, test: (text: string) => boolean): boolean {
  if (typeof value === 'string') return test(value);
  if (Array.isArray(value)) return value.some((item) => someString(item, test));
  return value !== null && typeof value === 'object' && Object.values(value).some((item) => someString(item, test));
}

function approvalErrorMessage(error: BrowserActionError): string {
  switch (error.code) {
    case 'consumed': return 'That approval was already used. Take a new snapshot and ask again if another step is needed.';
    case 'expired': return 'That approval expired. Take a new snapshot and ask again if the step is still right.';
    case 'outdated': return 'That step was held for approval before Chickpea was updated, so it can no longer be taken. Take a new snapshot and ask the person to approve it again if it is still right.';
    case 'not_approved': return 'The person has not approved that step with their latest reply. Ask them to reply exactly "approve" in this thread, and end your reply.';
    default: return 'That approval is not for this conversation. Ask the person again if the step is still right.';
  }
}

export interface BrowserApprovalContext {
  session: BrowserTurnSession;
  logins: BrowserLoginBinder;
  approvals: BrowserApprovalOptions | undefined;
  formSteps: BrowserFormSteps;
  readPage: (pageInfo?: PageInfo) => Promise<BrowserPageReport>;
  stageArtifact: (artifact: { bytes: Uint8Array; filename: string; title: string; kind: 'image' }) => Promise<unknown>;
  redact: (text: string, budget?: RedactionBudget) => string;
  errorMessage: (error: unknown) => string;
  now: () => Date;
  navigationTimeoutMs: number;
  sleep: (ms: number) => Promise<void>;
  log?: Pick<FlueLogger, 'warn'> | undefined;
}

/** The held-step half of browser_act: asking for approval and taking an approved step. */
export function createBrowserApprovalSteps(context: BrowserApprovalContext) {
  const { session, logins, formSteps, readPage } = context;
  const refuse = (error: string) => ({ output: { error } });
  let swept = false;

  /** The mounted grant for the open session's login, when it still allows actions. */
  const actionLogin = async (): Promise<BrowserWebsiteLogin | string> => {
    const bound = session.binding;
    if (!bound || session.policy.readOnly) {
      return bound ? browserCheckOnlyRefusal(bound.host) : BROWSER_DATA_CHANGE_REFUSAL;
    }
    const login = classifyGrantedLogin(logins.granted, await logins.mounted(), bound.loginId);
    if (typeof login === 'string') return logins.revoked(bound.loginId);
    return login.level === 'act' ? login : browserCheckOnlyRefusal(login.host);
  };

  /** Hold a data-changing step until the person approves it in Slack. */
  const askApproval = async (data: BrowserStepInput) => {
    if (!session.active) return refuse(BROWSER_NO_PAGE_MESSAGE);
    const login = await actionLogin();
    if (typeof login === 'string') return { output: { refused: true, reason: login } };
    const approvals = context.approvals;
    if (!approvals) return refuse(BROWSER_NO_APPROVER_MESSAGE);
    const { page } = await requireOpenPage(session);
    const target = page.refs.get(data.ref);
    if (!target) {
      return { output: { error: `Unknown element reference ${data.ref}; take a new snapshot`, ...(await readPage()) } };
    }
    const info = await page.pageInfo();
    if (!websiteLoginMatchesUrl(login.host, new URL(info.url))) {
      return refuse(`The page is no longer on ${login.host}. Open it with browser_open first.`);
    }
    const prelude = formSteps.preludeFor(info.url);
    // Everything the record keeps about the step, and the words Slack shows for it.
    const step = {
      url: info.url,
      title: info.title,
      ref: data.ref,
      role: target.role,
      name: target.name,
      occurrence: occurrenceOf(page, data.ref, target),
      action: data.action,
      ...(data.text === undefined ? {} : { text: data.text }),
      ...(data.key === undefined ? {} : { key: data.key }),
      ...(data.submit === undefined ? {} : { submit: data.submit }),
      ...(prelude ? { prelude } : {}),
      description: describeBrowserAction(target, data.action, data),
    };
    // The record is stored, shown in Slack and replayed in a later turn, which knows no secret typed in this one.
    // A step any of whose strings holds one is refused whole, never stored with the secret redacted.
    const budget = new RedactionBudget();
    if (session.redactUrl(step.url, budget) !== step.url || someString(step, (text) => context.redact(text, budget) !== text)) {
      return refuse(BROWSER_APPROVAL_HOLDS_SECRET_MESSAGE);
    }
    // A key the browser cannot press would fail only once the step is replayed.
    if (step.action === 'press') {
      try {
        keyDefinition(step.key ?? '');
      } catch (error) {
        return refuse(context.errorMessage(error));
      }
    }
    const { description } = step;
    const settings = await approvals.settings();
    const at = context.now().getTime();
    // Cleanup of old records runs at most once a turn, and only once there is something to clear.
    if (!swept) {
      swept = true;
      await sweepBrowserActions({ settings, now: at, minIndexSize: SWEEP_MIN_INDEX }).catch(() => undefined);
    }
    const [record, picture] = await Promise.all([
      createBrowserAction(settings, { ...approvals.scope, loginId: login.id, host: login.host, ...step, now: at }),
      page.screenshot({ format: 'jpeg', quality: 70 }).catch((error: unknown) => ({ error })),
    ]);
    // The picture of the page rides with the question; the step waits either way.
    const withheld = 'withheld' in picture ? picture.withheld : undefined;
    if (withheld) context.log?.warn('browser_act withheld a picture of the page', { reason: withheld });
    try {
      if ('error' in picture) throw picture.error;
      if ('bytes' in picture) {
        await context.stageArtifact({
          bytes: picture.bytes,
          filename: artifactFilename(undefined, 'about-to', 'jpg'),
          title: `About to: ${description}`.slice(0, 200),
          kind: 'image',
        });
      }
    } catch (error) {
      context.log?.warn('browser_act could not attach the approval screenshot', { error: errorFacts(error) });
    }
    approvals.onAwaitingApproval?.();
    return {
      output: {
        awaitingApproval: true, actionId: record.id, description, instruction: BROWSER_APPROVAL_INSTRUCTION,
        ...(withheld ? { note: browserApprovalScreenshotWithheldNote(withheld) } : {}),
      },
    };
  };

  /** Take a step the person approved: reopen its page, find the element again, act once. */
  const runApproved = async (actionId: string) => {
    const approvals = context.approvals;
    if (!approvals) return refuse(BROWSER_NO_APPROVER_MESSAGE);
    let record: BrowserActionRecord;
    try {
      record = await claimApprovedBrowserAction({
        settings: await approvals.settings(),
        id: actionId,
        scope: approvals.scope,
        messageTs: approvals.messageTs,
        now: context.now().getTime(),
      });
    } catch (error) {
      if (error instanceof BrowserActionError) {
        context.log?.warn('browser_act approval claim refused', { code: error.code });
        return refuse(approvalErrorMessage(error));
      }
      throw error;
    }
    const live = logins.liveReader();
    const login = classifyGrantedLogin(logins.granted, await live(), record.loginId);
    if (typeof login === 'string' || login.host !== record.host) return refuse(await logins.revoked(record.loginId));
    if (login.level !== 'act') return refuse(browserCheckOnlyRefusal(login.host));
    if (session.handedOff.has(login.id)) return refuse(BROWSER_HANDED_OFF_MESSAGE);
    const recordedHost = new URL(record.url).host;
    const timeoutMs = context.navigationTimeoutMs;
    // Navigating and acting take what the record stores, and their errors can repeat it to this
    // turn, which knows no secret typed in the one that asked: they name the step as the person
    // approved it instead.
    const replaying = async <T>(stage: 'navigate' | 'act', work: () => Promise<T>): Promise<T> => {
      try {
        return await work();
      } catch (error) {
        context.log?.warn('browser_act approved step failed', { stage, error: errorKind(error) });
        throw new Error(browserApprovedStepFailedMessage(record.description));
      }
    };
    let page: BrowserPage;
    let info: PageInfo;
    if (session.active && session.binding?.loginId === login.id) {
      page = (await requireOpenPage(session)).page;
      info = await page.pageInfo();
      if (info.url !== record.url) info = await replaying('navigate', () => page.navigate(record.url, { timeoutMs }));
    } else {
      page = (await session.ensureFor(await logins.bindingFor(login, live))).page;
      info = await replaying('navigate', () => page.navigate(record.url, { timeoutMs }));
    }
    const onRecordedHost = () => {
      try {
        return new URL(info.url).host === recordedHost;
      } catch {
        return false;
      }
    };
    const pageChanged = async (reason: 'host_changed' | 'element_missing', current?: PageInfo) => {
      context.log?.warn('browser_act approved step refused: page changed', { reason });
      return { output: { error: BROWSER_PAGE_CHANGED_MESSAGE, ...(await readPage(current)) } };
    };
    // Find an element again in fresh snapshots, allowing the page to finish rendering.
    const settledRef = async (step: Pick<BrowserFormStep, 'role' | 'name' | 'occurrence'>, current: PageInfo) => {
      await readPage(current);
      let ref = findRef(page, step);
      for (let attempt = 1; !ref && attempt < ELEMENT_SETTLE_ATTEMPTS; attempt += 1) {
        await context.sleep(ELEMENT_SETTLE_MS);
        await readPage();
        ref = findRef(page, step);
      }
      return ref;
    };
    if (!onRecordedHost()) return pageChanged('host_changed', info);
    // Restore what was filled in before the step, then find its element.
    for (const step of record.prelude ?? []) {
      const ref = await settledRef(step, info);
      if (!ref) return pageChanged('element_missing');
      info = await replaying('act', () => page.act(ref, step.action, {
        ...(step.text === undefined ? {} : { text: step.text }),
        ...(step.key === undefined ? {} : { key: step.key }),
      }));
      if (!onRecordedHost()) return pageChanged('host_changed', info);
    }
    const ref = await settledRef(record, info);
    if (!ref) return pageChanged('element_missing');
    const done = await replaying('act', () => page.act(ref, record.action, {
      ...(record.text === undefined ? {} : { text: record.text }),
      ...(record.key === undefined ? {} : { key: record.key }),
      ...(record.submit === undefined ? {} : { submit: record.submit }),
    }));
    formSteps.reset(done.url);
    return { output: { approvedStepTaken: record.description, ...(await readPage(done)) } };
  };

  return { askApproval, runApproved };
}
