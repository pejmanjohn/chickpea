/**
 * A stand-in for the web chat routes under `/admin/api/agents/:agentId/chat`,
 * answering as their contract says: generations named by an opaque handle,
 * incremental reads by revision, deleted keys, older pages by cursor, presses
 * bound to a message revision, and the refusals. A test drives the Agent's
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
    const named = request.method === 'GET' ? request.query.conversation : request.body.conversation;
    if (named !== undefined && named !== this.handle) {
      return Promise.resolve(json({ error: 'conversation_replaced', conversation: this.handle }, 409));
    }
    return Promise.resolve(request.method === 'GET' ? this.read(request.query) : this.mutate(request));
  };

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
        this.say({ from: 'person', sender: { name: 'Sam Rivera' }, text: { type: 'plain_text', text }, names: [] });
        this.running = true;
      }
      return json({ conversation: this.handle, revision: this.revision, accepted: true });
    }
    if (request.route === '/press') {
      const target = this.messages.find((message) => message.key === body.message);
      if (target && target.revision !== body.messageRevision) return json({ error: 'stale_control' }, 409);
      return json(this.pressAnswer?.(body) ?? { conversation: this.handle, revision: ++this.revision });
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
