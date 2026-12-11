/**
 * The part of the DOM the web chat renderer's `repaint` touches, over the HTML
 * the renderer writes: allowlisted tags, double-quoted attributes. A control
 * carries the same live and default state a browser gives it.
 */

const VOID = new Set(['br', 'hr', 'img', 'input']);
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': '\'' };

function decode(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|#39);/g, (_, name: string) => ENTITIES[name]!);
}

export class FakeDocument {
  activeElement: FakeElement | null = null;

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
  selectionStart: number | null = null;
  selectionEnd: number | null = null;
  private readonly attributes = new Map<string, string>();

  constructor(tag: string, readonly ownerDocument: FakeDocument) {
    this.tagName = tag.toUpperCase();
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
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
    const open: FakeElement[] = [this];
    for (const [, closing, tag, attributes, text] of html.matchAll(/<(\/?)([a-z0-9]+)((?: [a-z-]+(?:="[^"]*")?)*)>|([^<]+)/g)) {
      const parent = open.at(-1)!;
      if (text !== undefined) {
        parent.text += decode(text);
      } else if (closing) {
        const closed = open.pop()!;
        if (closed.tagName === 'TEXTAREA') closed.value = closed.defaultValue = closed.text;
      } else {
        const element = new FakeElement(tag!, this.ownerDocument);
        for (const [, name, value] of attributes!.matchAll(/ ([a-z-]+)(?:="([^"]*)")?/g)) element.attributes.set(name!, decode(value ?? ''));
        element.value = element.defaultValue = element.getAttribute('value') ?? '';
        element.checked = element.defaultChecked = element.getAttribute('checked') !== null;
        element.selected = element.defaultSelected = element.getAttribute('selected') !== null;
        element.open = element.getAttribute('open') !== null;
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

  /** Tag names and `[attribute]`, joined by commas: the selectors the renderer uses. */
  querySelectorAll(selector: string): FakeElement[] {
    const parts = selector.split(',');
    return this.descendants().filter((element) => parts.some((part) => (
      part.startsWith('[') ? element.getAttribute(part.slice(1, -1)) !== null : element.tagName === part.toUpperCase()
    )));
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
