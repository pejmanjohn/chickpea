/**
 * The part of the DOM the web chat renderer's `repaint` and the chat panel
 * touch, over the HTML they write: plain tags, double-quoted attributes. A
 * control carries the same live and default state a browser gives it.
 */

const VOID = new Set(['br', 'hr', 'img', 'input']);
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': '\'' };

function decode(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|#39);/g, (_, name: string) => ENTITIES[name]!);
}

export interface FakeEvent {
  type: string;
  target: FakeElement;
  key?: string;
  shiftKey?: boolean;
  keyCode?: number;
  isComposing?: boolean;
  defaultPrevented: boolean;
  preventDefault(): void;
}

type FakeListener = (event: FakeEvent) => void;

export class FakeDocument {
  activeElement: FakeElement | null = null;
  hidden = false;
  readonly listeners = new Map<string, FakeListener[]>();
  readonly documentElement = new FakeElement('html', this);
  readonly body = new FakeElement('body', this);

  constructor() {
    this.documentElement.appendChild(this.body);
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  querySelector(selector: string): FakeElement | null {
    return this.documentElement.querySelector(selector);
  }

  addEventListener(type: string, listener: FakeListener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  /** A message node holding the HTML `message()` returned. */
  mount(html: string): FakeElement {
    const root = new FakeElement('body', this);
    root.innerHTML = html;
    return root.children[0]!;
  }
}

export class FakeElement {
  readonly tagName: string;
  children: FakeElement[] = [];
  parent: FakeElement | null = null;
  text = '';
  writes = 0;
  value = '';
  defaultValue = '';
  checked = false;
  defaultChecked = false;
  selected = false;
  defaultSelected = false;
  open = false;
  hidden = false;
  disabled = false;
  inert = false;
  private scrolled = 0;
  scrollHeight = 0;
  clientHeight = 0;
  readonly style: Record<string, string> = {};
  private readonly listeners = new Map<string, FakeListener[]>();
  selectionStart: number | null = null;
  selectionEnd: number | null = null;
  private readonly attributes = new Map<string, string>();

  constructor(tag: string, readonly ownerDocument: FakeDocument) {
    this.tagName = tag.toUpperCase();
  }

  get scrollTop(): number {
    return this.scrolled;
  }

  /** Kept within what there is to scroll, as a browser keeps it. */
  set scrollTop(value: number) {
    this.scrolled = Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight));
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  get innerHTML(): string {
    return this.text + this.children.map((child) => child.outerHTML).join('');
  }

  /** Tags, attributes and text, enough to search what a person could be shown. */
  get outerHTML(): string {
    const attributes = [...this.attributes].map(([name, value]) => ` ${name}="${value}"`).join('');
    return `<${this.tagName.toLowerCase()}${attributes}>${this.innerHTML}</${this.tagName.toLowerCase()}>`;
  }

  get className(): string {
    return this.attributes.get('class') ?? '';
  }

  set className(value: string) {
    this.attributes.set('class', value);
  }

  set innerHTML(html: string) {
    this.writes += 1;
    this.children = [];
    this.text = '';
    const open: FakeElement[] = [this];
    for (const [, closing, tag, attributes, text] of html.matchAll(/<(\/?)([a-z0-9]+)((?: [a-zA-Z-]+(?:="[^"]*")?)*)>|([^<]+)/g)) {
      const parent = open.at(-1)!;
      if (text !== undefined) {
        parent.text += decode(text);
      } else if (closing) {
        const closed = open.pop()!;
        if (closed.tagName === 'TEXTAREA') closed.value = closed.defaultValue = closed.text;
      } else {
        const element = new FakeElement(tag!, this.ownerDocument);
        for (const [, name, value] of attributes!.matchAll(/ ([a-zA-Z-]+)(?:="([^"]*)")?/g)) element.attributes.set(name!, decode(value ?? ''));
        element.value = element.defaultValue = element.getAttribute('value') ?? '';
        element.checked = element.defaultChecked = element.getAttribute('checked') !== null;
        element.selected = element.defaultSelected = element.getAttribute('selected') !== null;
        element.open = element.getAttribute('open') !== null;
        element.hidden = element.getAttribute('hidden') !== null;
        element.disabled = element.getAttribute('disabled') !== null;
        element.parent = parent;
        parent.children.push(element);
        if (!VOID.has(tag!)) open.push(element);
      }
    }
    if (this.ownerDocument.activeElement && !this.ownerDocument.activeElement.attached()) this.ownerDocument.activeElement = null;
  }

  private attached(): boolean {
    return this.parent === null || (this.parent.children.includes(this) && this.parent.attached());
  }

  private descendants(): FakeElement[] {
    return this.children.flatMap((child) => [child, ...child.descendants()]);
  }

  /** Tag names, `.class`, `[attribute]` and `[attribute="value"]`, joined by commas. */
  matches(selector: string): boolean {
    return selector.split(',').some((part) => {
      const attribute = part.match(/^\[([a-zA-Z-]+)(?:="([^"]*)")?\]$/);
      if (attribute) {
        const value = this.getAttribute(attribute[1]!);
        return value !== null && (attribute[2] === undefined || value === attribute[2]);
      }
      return part.startsWith('.') ? this.className.split(' ').includes(part.slice(1)) : this.tagName === part.toUpperCase();
    });
  }

  querySelectorAll(selector: string): FakeElement[] {
    return this.descendants().filter((element) => element.matches(selector));
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  closest(selector: string): FakeElement | null {
    return this.matches(selector) ? this : this.parent?.closest(selector) ?? null;
  }

  appendChild(child: FakeElement): FakeElement {
    return this.insertBefore(child, null);
  }

  insertBefore(child: FakeElement, before: FakeElement | null): FakeElement {
    child.parent?.removeChild(child);
    child.parent = this;
    this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, child);
    return child;
  }

  removeChild(child: FakeElement): FakeElement {
    this.children.splice(this.children.indexOf(child), 1);
    child.parent = null;
    return child;
  }

  replaceChild(next: FakeElement, old: FakeElement): FakeElement {
    this.insertBefore(next, old);
    return this.removeChild(old);
  }

  get nextSibling(): FakeElement | null {
    const siblings = this.parent?.children ?? [];
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }

  addEventListener(type: string, listener: FakeListener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  /** Runs the listeners for an event here, on each ancestor, then on the document, as bubbling does. */
  dispatch(type: string, init: Pick<FakeEvent, 'key' | 'shiftKey' | 'keyCode' | 'isComposing'> = {}): FakeEvent {
    const event: FakeEvent = { type, target: this, ...init, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    for (let node: FakeElement | null = this; node; node = node.parent) node.listeners.get(type)?.forEach((listener) => listener(event));
    this.ownerDocument.listeners.get(type)?.forEach((listener) => listener(event));
    return event;
  }

  /** The first element with this control token. */
  control(token: string): FakeElement {
    const found = this.querySelectorAll('[data-sk-control]').find((element) => element.getAttribute('data-sk-control') === token);
    if (!found) throw new Error(`No control ${token}.`);
    return found;
  }

  get parentNode(): FakeElement | null {
    return this.parent;
  }

  get textContent(): string {
    return this.text + this.children.map((child) => child.textContent).join('');
  }

  set textContent(value: string) {
    this.children = [];
    this.text = value;
  }

  get options(): FakeElement[] {
    return this.querySelectorAll('option');
  }

  contains(other: FakeElement | null): boolean {
    return other !== null && (other === this || this.contains(other.parent));
  }

  focus(): void {
    this.ownerDocument.activeElement = this;
  }

  setSelectionRange(start: number, end: number): void {
    if (this.getAttribute('type') === 'number') throw new Error('InvalidStateError');
    this.selectionStart = start;
    this.selectionEnd = end;
  }
}
