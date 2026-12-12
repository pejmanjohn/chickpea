/**
 * A stand-in for the web chat routes under `/admin/api/agents/:agentId/chat`,
 * answering as their contract says: generations named by an opaque handle,
 * incremental reads by revision, deleted keys, older pages by cursor, presses
 * bound to a message revision, one answer per idempotency key, and the refusals. A test drives the Agent's
 * side through `say`, `edit`, `remove`, `finish` and the public fields.
 */

export interface FakeResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}

export interface ChatRequest {
  method: string;
  route: string;
  query: Record<string, string>;
  key: string | undefined;
  contentType: string | undefined;
  body: Record<string, unknown>;
}

interface Stored {
  key: string;
  revision: number;
  display: Record<string, unknown>;
}

type Refusal = { status: number; error: string } | 'network';

function json(body: unknown, status = 200): FakeResponse {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
}

export function agentMessage(patch: Record<string, unknown>): Record<string, unknown> {
  return { from: 'agent', sender: { name: 'Pipeline' }, at: Date.UTC(2026, 11, 10, 22, 14), names: [], ...patch };
}

export class FakeChatApi {
  available = true;
  /** Refuses every route with this, as the chat rule or an unready deployment does. */
  refusal: Refusal | undefined;
  running = false;
  status: string | null = null;
  modal: Record<string, unknown> | null = null;
  pageSize = 50;
  /** A read since a revision holds at most this many changes, then answers like a first read with `resync`. */
  deltaLimit = Number.POSITIVE_INFINITY;
  /** Answers the next POST with this instead of acting, as the routes do while the same key is still being answered. */
  busyOnce: string | undefined;
  /** How many of the next mutations are taken with the answer lost on its way back. */
  lose = 0;
  /** What a press answers with instead of the default. */
  pressAnswer: ((body: Record<string, unknown>) => Record<string, unknown> | undefined) | undefined;
  readonly requests: ChatRequest[] = [];

  private generation = 1;
  private revision = 0;
  private messages: Stored[] = [];
  private deleted: Array<{ key: string; revision: number }> = [];
  private agentChangedAt = 0;
  private nextKey = 1;
  private readonly sends = new Map<string, string>();
  private readonly answers = new Map<string, FakeResponse>();

  constructor(readonly agentId: string) {}

  get handle(): string {
    return `opaque-generation-${this.generation}-9f3b1c7e`;
  }

  say(display: Record<string, unknown>): string {
    const key = `opaque-message-${this.nextKey++}-c41d77aa`;
    this.messages.push({ key, revision: ++this.revision, display });
    return key;
  }

  edit(key: string, display: Record<string, unknown>): void {
    const stored = this.messages.find((message) => message.key === key)!;
    stored.display = display;
    stored.revision = ++this.revision;
  }

  remove(key: string): void {
    this.messages = this.messages.filter((message) => message.key !== key);
    this.deleted.push({ key, revision: ++this.revision });
  }

  finish(): void {
    this.running = false;
    this.status = null;
    this.revision += 1;
  }

  changeAgent(): void {
    this.agentChangedAt = ++this.revision;
  }

  /** New chat, as another tab would start it. */
  replace(): void {
    this.generation += 1;
    this.revision = 0;
    this.messages = [];
    this.deleted = [];
    this.running = false;
    this.status = null;
    this.modal = null;
  }

  /**
   * Keeps back the answer to every request `match` picks, as a slow network does, until the
   * returned function is called. The request reaches the routes only then.
   */
  hold(match: (url: string, method: string) => boolean): () => void {
    const answer = this.fetch;
    const waiting: Array<() => void> = [];
    this.fetch = (url, options = {}) => (match(url, options.method ?? 'GET')
      ? new Promise<void>((resolve) => { waiting.push(resolve); }).then(() => answer(url, options))
      : answer(url, options));
    return () => {
      this.fetch = answer;
      waiting.forEach((resolve) => resolve());
    };
  }

  calls(method: string, route: string): ChatRequest[] {
    return this.requests.filter((request) => request.method === method && request.route === route);
  }

  fetch = (url: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<FakeResponse> => {
    const [path, search = ''] = url.split('?');
    const base = `/admin/api/agents/${encodeURIComponent(this.agentId)}/chat`;
    if (!path!.startsWith(base)) return Promise.resolve(json({ error: 'not_found' }, 404));
    const request: ChatRequest = {
      method: options.method ?? 'GET',
      route: path!.slice(base.length),
      query: Object.fromEntries(new URLSearchParams(search)),
      key: options.headers?.['idempotency-key'],
      contentType: options.headers?.['content-type'],
      body: options.body ? JSON.parse(options.body) as Record<string, unknown> : {},
    };
    this.requests.push(request);
    if (request.route === '/availability') return Promise.resolve(json({ available: this.available && !this.refusal }));
    if (this.refusal === 'network') return Promise.reject(new TypeError('Failed to fetch'));
    if (this.refusal) return Promise.resolve(json({ error: this.refusal.error }, this.refusal.status));
    if (request.method === 'GET') return Promise.resolve(this.current(request.query.conversation) ?? this.read(request.query));
    if (this.busyOnce && request.route === this.busyOnce) {
      this.busyOnce = undefined;
      return Promise.resolve(json({ error: 'request_in_progress' }, 409));
    }
    const answer = this.once(request);
    if (this.lose > 0) {
      this.lose -= 1;
      return Promise.reject(new TypeError('Failed to fetch'));
    }
    return Promise.resolve(answer);
  };

  private current(named: unknown): FakeResponse | undefined {
    if (named === undefined || named === this.handle) return undefined;
    return json({ error: 'conversation_replaced', conversation: this.handle }, 409);
  }

  /** A repeated key gets its first answer. A send keeps its own rule, which also compares the text. */
  private once(request: ChatRequest): FakeResponse {
    const key = request.key ?? '';
    if (request.route === '/upload') return json({ upload: 'sealed-upload' });
    if (request.route === '/messages') return this.current(request.body.conversation) ?? this.mutate(request);
    const answer = this.answers.get(key) ?? this.current(request.body.conversation) ?? this.mutate(request);
    this.answers.set(key, answer);
    return answer;
  }

  private shown(stored: Stored): Record<string, unknown> {
    return { ...stored.display, key: stored.key, revision: stored.revision };
  }

  private read(query: Record<string, string>): FakeResponse {
    const state = {
      conversation: this.handle, revision: this.revision, running: this.running, status: this.status,
      deleted: [] as string[], olderCursor: null as string | null, modal: this.modal, agentChanged: false,
    };
    if (query.before !== undefined) {
      const end = Number(query.before);
      const start = Math.max(0, end - this.pageSize);
      return json({ ...state, messages: this.messages.slice(start, end).map((message) => this.shown(message)), olderCursor: start > 0 ? String(start) : null });
    }
    if (query.since === undefined) {
      const start = Math.max(0, this.messages.length - this.pageSize);
      return json({ ...state, messages: this.messages.slice(start).map((message) => this.shown(message)), olderCursor: start > 0 ? String(start) : null });
    }
    const since = Number(query.since);
    const changed = this.messages.filter((message) => message.revision > since);
    if (changed.length > this.deltaLimit) {
      const start = Math.max(0, this.messages.length - this.pageSize);
      return json({
        ...state, resync: true, olderCursor: start > 0 ? String(start) : null,
        messages: this.messages.slice(start).map((message) => this.shown(message)),
        deleted: this.deleted.filter((entry) => entry.revision > since).map((entry) => entry.key),
      });
    }
    return json({
      ...state,
      messages: this.messages.filter((message) => message.revision > since).sort((a, b) => a.revision - b.revision).map((message) => this.shown(message)),
      deleted: this.deleted.filter((entry) => entry.revision > since).map((entry) => entry.key),
      agentChanged: this.agentChangedAt > since,
    });
  }

  private mutate(request: ChatRequest): FakeResponse {
    const { body } = request;
    if (request.route === '/messages') {
      const text = String(body.text ?? '');
      const sent = this.sends.get(request.key ?? '');
      if (sent !== undefined && sent !== text) return json({ error: 'duplicate_message' }, 409);
      if (sent === undefined) {
        this.sends.set(request.key ?? '', text);
        this.say({ from: 'person', sender: { name: 'Sam Rivera' }, text: { type: 'plain_text', text }, names: [], clientMessageId: request.key });
        this.running = true;
      }
      return json({ conversation: this.handle, revision: this.revision, accepted: true });
    }
    if (request.route === '/press') {
      const modal = this.modal?.key === body.message ? this.modal : undefined;
      const target = this.messages.find((message) => message.key === body.message);
      if ((target ?? modal) && (target ?? modal)!.revision !== body.messageRevision) return json({ error: 'stale_control' }, 409);
      const answer = this.pressAnswer?.(body);
      this.revision += 1;
      // A press changes its message, so a second press drawn from the same revision is refused.
      if (target) target.revision = this.revision;
      if (modal && !answer?.errors && (body.dismiss === true || body.control === modal.token)) this.modal = null;
      return json(answer ?? { conversation: this.handle, revision: this.revision });
    }
    if (request.route === '/stop') {
      this.finish();
      return json({ conversation: this.handle, revision: this.revision });
    }
    if (request.route === '/new') {
      this.replace();
      return json({ conversation: this.handle, revision: 0 });
    }
    return json({ error: 'not_found' }, 404);
  }
}
