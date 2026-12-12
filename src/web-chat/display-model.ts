/**
 * The display model for Admin's web chat: a recorded Slack message projected
 * into what the browser may see. Every field is copied by name from an
 * allowlist, so `action_id`, `block_id`, `value`, `private_metadata`,
 * `response_url` and Slack, surface and proposal ids never leave the server.
 * See docs/design/agent-web-chat.md, "The read route and the display model".
 */

type Json = Record<string, unknown>;

/** A recorded message in Slack's wire format, as the web conversation store keeps it. */
export interface StoredSlackMessage {
  from: 'agent' | 'person';
  /** Slack's `ts`: seconds since the epoch, with a fraction. */
  ts?: string;
  text?: string;
  /** `false` for a message Slack shows as literal text. */
  mrkdwn?: boolean;
  blocks?: readonly unknown[];
  /** Every chunk sent to chat.startStream, appendStream and stopStream, in order. */
  chunks?: readonly unknown[];
  streaming?: boolean;
  username?: string;
  icon_url?: string;
  reactions?: readonly string[];
  /** The files the message shares, as the store names them: `id`, `name`, `type` and `size`. */
  files?: readonly unknown[];
}

/** Names as the viewer may see them. An id the viewer may not see returns `undefined`. */
export interface DisplayNameLookup {
  user(id: string): string | undefined;
  channel(id: string): string | undefined;
  group(id: string): string | undefined;
}

export interface DisplayOptions {
  names: DisplayNameLookup;
  /** Admin's own origin. A sender's avatar may load from the paths in SELF_AVATAR_PATHS there, and nothing else may. */
  selfOrigin?: string;
  /**
   * The Agent's avatar where the Slack gateway publishes it for Slack, which is the URL its messages carry
   * once it is in a Channel, and the same image at Admin's own origin, which is the one the browser loads.
   */
  agentAvatar?: { published: string; served: string };
  /** The people or Channels the viewer may choose in a picker, as labels in a stable order. */
  pickerOptions?(kind: 'user' | 'channel'): readonly string[];
}

/**
 * Names one control of one message: the path from the message's `blocks` to
 * the element, such as `2.elements.0` or `1.accessory`. A choice in a select
 * or checkbox group is the option's index. The read route binds a token to
 * the message revision it was issued for.
 */
export type ControlToken = string & { readonly __controlToken: unique symbol };

export interface DisplayName {
  kind: 'user' | 'channel' | 'group';
  name: string;
}

export interface DisplayText {
  type: 'mrkdwn' | 'plain_text';
  text: string;
  emoji?: false;
}

export interface DisplayOption {
  text: DisplayText;
  description?: DisplayText;
}

export interface DisplayConfirm {
  title: DisplayText;
  text: DisplayText;
  confirm: DisplayText;
  deny: DisplayText;
  style?: 'primary' | 'danger';
}

export type DisplayElement =
  | {
      type: 'button';
      text: DisplayText;
      /** Absent on a link button, which only opens its `url`. */
      token?: ControlToken;
      url?: string;
      style?: 'primary' | 'danger';
      confirm?: DisplayConfirm;
      label?: string;
    }
  | {
      type: 'static_select' | 'multi_static_select' | 'checkboxes'
        | 'users_select' | 'multi_users_select' | 'conversations_select' | 'multi_conversations_select';
      token: ControlToken;
      placeholder?: DisplayText;
      options: DisplayOption[];
      initial?: number[];
    }
  | {
      type: 'datepicker' | 'timepicker' | 'datetimepicker';
      token: ControlToken;
      placeholder?: DisplayText;
      initial?: string;
    }
  | {
      type: 'plain_text_input' | 'number_input' | 'email_text_input' | 'url_text_input';
      token: ControlToken;
      placeholder?: DisplayText;
      initial?: string;
      multiline?: true;
      max_length?: number;
      decimal?: true;
    };

export interface DisplayCell {
  text: string;
  number?: true;
}

export interface DisplayCard {
  type: 'card';
  title: DisplayText;
  subtitle?: DisplayText;
  body?: DisplayText;
  subtext?: DisplayText;
  /** `src` when Admin may load the image, else `href` when it is a web link. */
  image?: { alt: string; src?: string; href?: string };
  actions?: DisplayElement[];
}

/** A pie chart has one series; its categories are the segments. */
export interface DisplayChart {
  type: 'pie' | 'bar' | 'line' | 'area';
  categories: string[];
  series: Array<{ name: string; values: number[] }>;
  x_label?: string;
  y_label?: string;
}

export type DisplayBlock =
  | { type: 'markdown'; text: string }
  | { type: 'section'; text?: DisplayText; fields?: DisplayText[]; accessory?: DisplayElement }
  | { type: 'context'; elements: DisplayText[] }
  | { type: 'actions'; elements: DisplayElement[] }
  | { type: 'input'; label: DisplayText; hint?: DisplayText; optional?: true; element: DisplayElement }
  | { type: 'table'; rows: DisplayCell[][]; columns: Array<{ align?: 'left' | 'center' | 'right'; wrap?: boolean }> }
  | { type: 'data_table'; caption: string; rows: DisplayCell[][]; page_size: number; row_header: number }
  | DisplayCard
  | { type: 'carousel'; elements: DisplayCard[] }
  | { type: 'container'; title: DisplayText; collapsible?: true; collapsed?: true; blocks: DisplayBlock[] }
  | { type: 'data_visualization'; title: string; chart: DisplayChart };

export interface DisplayTask {
  title: string;
  status: 'pending' | 'in_progress' | 'complete' | 'error';
  details?: string;
}

/**
 * A file the message shares. `name` is the name as written, as Slack shows
 * a file's, so the download carries the name the chip shows. `token` is the
 * file's id here; the read route
 * seals it into the download token the browser holds. `image` marks a type
 * the panel may show inline (INLINE_IMAGE_TYPES).
 */
export interface DisplayFile {
  name: string;
  type: string;
  size: number;
  token: string;
  image?: true;
}

/** The only types the panel shows inline, and the only ones the download route serves under their own type. */
export const INLINE_IMAGE_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

export interface DisplayMessage {
  from: 'agent' | 'person';
  sender: { name: string; avatar?: string };
  /** Milliseconds since the epoch. */
  at?: number;
  streaming?: true;
  tasks?: DisplayTask[];
  /** Streamed text, in Slack's markdown. */
  markdown?: string;
  blocks?: DisplayBlock[];
  /** The message text, present only when nothing else draws. */
  text?: DisplayText;
  reactions?: string[];
  files?: DisplayFile[];
  /** What `<@N>` in this message's mrkdwn and markdown names: N indexes this list. */
  names: DisplayName[];
}

/** An open modal's view: its title, its buttons' labels and its blocks, whose inputs are its fields. */
export interface DisplayModal {
  title?: DisplayText;
  submit?: DisplayText;
  close?: DisplayText;
  blocks: DisplayBlock[];
  /** What `<@N>` in the blocks' mrkdwn names. */
  names: DisplayName[];
}

/** The remote sources in Admin's CSP `img-src` (src/admin/routes.ts). */
export const ADMIN_IMAGE_SOURCES = ['https://*.slack-edge.com', 'https://secure.gravatar.com'] as const;

/**
 * Where Admin's own origin serves Agent avatars: the default pool
 * (src/assets/public-assets.ts) and an Agent's uploads (agentAvatarUrl). A
 * message names its own image URLs, and the browser sends the viewer's cookie
 * to this origin, so no other path here may load.
 */
const SELF_AVATAR_PATHS = [
  /^\/chickpea-avatars\/agent-defaults\/[\w.-]+$/,
  /^\/assets\/(?:i\/[\w.~%-]+\/)?agents\/[\w.~%-]+\/avatar\/\d+$/,
];

/** A message projects at most this much text. What follows it is left out. */
const MAX_TEXT = 200_000;
const MAX_ID = 80;
const MAX_LABEL = 200;
const MAX_CONTAINER_DEPTH = 8;

interface Projection {
  options: DisplayOptions;
  names: DisplayName[];
  nameIndex: Map<string, number>;
  textLeft: number;
  containerDepth: number;
}

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function oneOf<const T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return allowed.find((entry) => entry === value);
}

function present<T>(value: T | undefined): value is T {
  return value !== undefined;
}

/** `key: value` when the value exists, so an absent field is absent rather than `undefined`. */
function optional<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };
}

function webUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value.trim());
    const web = url.protocol === 'https:' || url.protocol === 'http:';
    return web && !url.username && !url.password ? url : undefined;
  } catch {
    return undefined;
  }
}

/** The URL when Admin's `img-src` lets the browser load it from another host. */
export function adminImageUrl(value: unknown): string | undefined {
  const url = webUrl(value);
  if (!url || url.protocol !== 'https:' || url.port !== '') return undefined;
  const allowed = ADMIN_IMAGE_SOURCES.some((source) => {
    const host = source.slice('https://'.length);
    if (!host.startsWith('*.')) return url.hostname === host;
    const suffix = host.slice(1);
    return url.hostname.endsWith(suffix) && /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/.test(url.hostname.slice(0, -suffix.length));
  });
  return allowed ? url.href : undefined;
}

/** A sender's avatar: an image `adminImageUrl` allows, or one of Admin's own avatar paths. */
export function adminAvatarUrl(value: unknown, selfOrigin?: string): string | undefined {
  const url = webUrl(value);
  if (!url || selfOrigin === undefined || url.origin !== selfOrigin) return adminImageUrl(value);
  const served = url.search === '' && url.hash === '' && !/%(?:2f|5c)/i.test(url.pathname) &&
    SELF_AVATAR_PATHS.some((path) => path.test(url.pathname));
  return served ? url.href : undefined;
}

const OPEN = '(?:<|&lt;)';
const CLOSE = '(?:>|&gt;)';
const LABEL = `((?:(?!&gt;)[^<>\\n]){0,${MAX_LABEL}})`;
const MARK = '\uE000\\d+\uE001';
const GAP = `((?:[ \\t]|${MARK})*)`;
// How a mention opens, as Slack sends it and as text that escaped it: Slack would show the second form's id
// as written. A name an earlier pass marked inside it is read past. The id ends where a `slack://` link
// begins, so the link is still whole when SLACK_LINK takes it out. Nothing follows the last repetition, so
// the pattern never backtracks.
const OPENING = new RegExp(`${OPEN}(@|#|!subteam\\^)${GAP}((?:(?!slack://)[^<>|&\\s\uE000\uE001])*)${GAP}`, 'gi');
const LABEL_END = /[<>\n]|&gt;/g;
// A `slack://` link in either grammar or bare, which leaves its label. Each alternative bounds what one
// attempt reads.
const SLACK_LINK = new RegExp([
  `${OPEN}slack://(?:(?!&gt;)[^<>|\\n]){0,2000}(?:\\|${LABEL})?${CLOSE}`,
  `\\[([^\\[\\]\\n]{0,${MAX_LABEL}})\\]\\(\\s*<?slack://[^\\s()<>]{0,2000}>?\\s*\\)`,
  'slack://[^\\s<>|)\\]]*',
].join('|'), 'gi');
const GROUP_LABEL = /^[\p{L}\p{N} ._-]{1,80}$/u;

function nameIndex(sigil: string, id: string, label: string | undefined, projection: Projection): number {
  const kind = sigil === '@' ? 'user' : sigil === '#' ? 'channel' : 'group';
  const key = `${kind}:${id}`;
  const known = projection.nameIndex.get(key);
  if (known !== undefined) return known;
  const { names } = projection.options;
  const written = label?.replace(/^@+/, '').trim() ?? '';
  const name = kind === 'user' ? names.user(id) ?? 'someone'
    : kind === 'channel' ? names.channel(id) ?? 'private-channel'
    : names.group(id) ?? (GROUP_LABEL.test(written) ? written : 'someone');
  const index = projection.names.push({ kind, name }) - 1;
  projection.nameIndex.set(key, index);
  return index;
}

/**
 * One pass over the text, reading each character a bounded number of times.
 * A mention that closes becomes a mark for its name, whatever the length of
 * its label, and one whose id is too long to be an id is removed. A mention
 * that never closes loses its id. It keeps its opening only when a token
 * follows the id, so that what a later pass leaves there is still read as
 * part of the mention.
 */
function withMarks(text: string, projection: Projection): string {
  let out = '';
  let at = 0;
  let unclosedUntil = 0;
  OPENING.lastIndex = 0;
  for (let match = OPENING.exec(text); match; match = OPENING.exec(text)) {
    const [opening, sigil, before, id, after] = match as unknown as [string, string, string, string, string];
    const end = match.index + opening.length;
    const piped = text[end] === '|';
    let stop = end;
    if (piped) {
      LABEL_END.lastIndex = end + 1;
      stop = end + 1 < unclosedUntil ? unclosedUntil : LABEL_END.exec(text)?.index ?? text.length;
    }
    const close = text.startsWith('>', stop) ? 1 : text.startsWith('&gt;', stop) ? 4 : 0;
    if (piped && !close) unclosedUntil = stop;
    if (!close && !id) continue;
    const marks = (part: string) => part.replace(/[ \t]/g, '');
    out += text.slice(at, match.index);
    if (close) {
      const label = piped && stop - end - 1 <= MAX_LABEL ? text.slice(end + 1, stop) : undefined;
      out += marks(before + after) + (id.length <= MAX_ID ? `\uE000${nameIndex(sigil, id, label, projection)}\uE001` : '');
      at = stop + close;
    } else if (piped) {
      out += marks(before + after);
      at = end + 1;
    } else {
      const tokenFollows = text.startsWith('<', end) || text.startsWith('&lt;', end);
      out += tokenFollows ? opening.slice(0, opening.length - id.length - after.length) : marks(before);
      at = end - after.length;
    }
    OPENING.lastIndex = at;
  }
  return out + text.slice(at);
}

/**
 * Text with no Slack id left in it. Each mention is drawn by `draw` from its
 * index in the message's names, and a `slack://` link leaves its label.
 * Taking a link or a name out can join the text around it into a new mention
 * or link, so this repeats. Text still not clean after a few passes was built
 * to be so, and draws nothing.
 */
function named(text: string, projection: Projection, draw: (index: number) => string): string {
  let clean = text.slice(0, projection.textLeft).replace(/[\uE000\uE001]/g, '');
  projection.textLeft -= clean.length;
  for (let pass = 0; pass < 5; pass += 1) {
    const next = withMarks(clean, projection)
      .replace(SLACK_LINK, (_token, angled?: string, bracketed?: string) => angled ?? bracketed ?? '');
    if (next === clean) return clean.replace(/\uE000(\d+)\uE001/g, (_mark, index: string) => draw(Number(index)));
    clean = next;
  }
  return '';
}

/** In mrkdwn and markdown, every user, Channel and user-group token becomes `<@N>`, where N indexes the message's names. */
function withNames(text: string, projection: Projection): string {
  return named(text, projection, (index) => `<@${index}>`);
}

/** In text Slack shows as written, a token reads as its name. */
function literal(text: string, projection: Projection): string {
  return named(text, projection, (index) => {
    const name = projection.names[index]!;
    return `${name.kind === 'channel' ? '#' : '@'}${name.name}`;
  });
}

function label(value: unknown, projection: Projection): string | undefined {
  return typeof value === 'string' ? literal(value, projection) : undefined;
}

/** A text object read as plain text whatever type it claims, as Slack reads a button's. */
function plainText(value: unknown, projection: Projection): DisplayText | undefined {
  if (!isObject(value) || typeof value.text !== 'string') return undefined;
  return { type: 'plain_text', text: literal(value.text, projection), ...(value.emoji === false ? { emoji: false as const } : {}) };
}

function textObject(value: unknown, projection: Projection): DisplayText | undefined {
  if (!isObject(value) || typeof value.text !== 'string') return undefined;
  if (value.type === 'mrkdwn') return { type: 'mrkdwn', text: withNames(value.text, projection) };
  return value.type === 'plain_text' ? plainText(value, projection) : undefined;
}

function optionObject(value: unknown, projection: Projection): DisplayOption | undefined {
  const text = isObject(value) ? textObject(value.text, projection) : undefined;
  if (!isObject(value) || !text) return undefined;
  return { text, ...optional('description', textObject(value.description, projection)) };
}

type ElementProjector = (element: Json, token: ControlToken, projection: Projection) => DisplayElement | undefined;

function select(type: 'static_select' | 'multi_static_select' | 'checkboxes'): ElementProjector {
  return (element, token, projection) => {
    const source = list(element.options);
    const initial = [element.initial_option, ...list(element.initial_options)]
      .map((chosen) => source.findIndex((option) => isObject(option) && isObject(chosen) && option.value === chosen.value))
      .filter((index) => index >= 0);
    return {
      type, token,
      ...optional('placeholder', textObject(element.placeholder, projection)),
      // An option that does not draw keeps its place, so a choice's index still names it.
      options: source.map((option) => optionObject(option, projection) ?? { text: { type: 'plain_text', text: '' } }),
      ...(initial.length ? { initial } : {}),
    };
  };
}

function picker(
  type: 'users_select' | 'multi_users_select' | 'conversations_select' | 'multi_conversations_select',
  kind: 'user' | 'channel',
): ElementProjector {
  return (element, token, projection) => ({
    type, token,
    ...optional('placeholder', textObject(element.placeholder, projection)),
    options: (projection.options.pickerOptions?.(kind) ?? []).map((label) => ({ text: { type: 'plain_text', text: label } })),
  });
}

function moment(type: 'datepicker' | 'timepicker' | 'datetimepicker', initial?: { key: string; shape: RegExp }): ElementProjector {
  return (element, token, projection) => {
    const value = initial ? string(element[initial.key]) : undefined;
    return {
      type, token,
      ...optional('placeholder', textObject(element.placeholder, projection)),
      ...(value !== undefined && initial?.shape.test(value) ? { initial: value } : {}),
    };
  };
}

function input(type: 'plain_text_input' | 'number_input' | 'email_text_input' | 'url_text_input'): ElementProjector {
  return (element, token, projection) => ({
    type, token,
    ...optional('placeholder', textObject(element.placeholder, projection)),
    ...optional('initial', label(element.initial_value, projection)),
    ...(element.multiline === true ? { multiline: true as const } : {}),
    ...optional('max_length', finite(element.max_length)),
    ...(element.is_decimal_allowed === true ? { decimal: true as const } : {}),
  });
}

function confirmObject(value: unknown, projection: Projection): DisplayConfirm | undefined {
  if (!isObject(value)) return undefined;
  const [title, text, confirm, deny] = [value.title, value.text, value.confirm, value.deny]
    .map((part) => textObject(part, projection));
  if (!title || !text || !confirm || !deny) return undefined;
  return { title, text, confirm, deny, ...optional('style', oneOf(value.style, ['primary', 'danger'])) };
}

const ELEMENTS: Record<DisplayElement['type'], ElementProjector> = {
  button: (element, token, projection) => {
    const text = plainText(element.text, projection);
    if (!text) return undefined;
    const link = element.url !== undefined;
    return {
      type: 'button', text,
      ...(link ? optional('url', webUrl(element.url)?.href) : { token }),
      ...optional('style', oneOf(element.style, ['primary', 'danger'])),
      ...optional('confirm', confirmObject(element.confirm, projection)),
      ...optional('label', label(element.accessibility_label, projection)),
    };
  },
  static_select: select('static_select'),
  multi_static_select: select('multi_static_select'),
  checkboxes: select('checkboxes'),
  users_select: picker('users_select', 'user'),
  multi_users_select: picker('multi_users_select', 'user'),
  conversations_select: picker('conversations_select', 'channel'),
  multi_conversations_select: picker('multi_conversations_select', 'channel'),
  datepicker: moment('datepicker', { key: 'initial_date', shape: /^\d{4}-\d{2}-\d{2}$/ }),
  timepicker: moment('timepicker', { key: 'initial_time', shape: /^\d{2}:\d{2}$/ }),
  datetimepicker: moment('datetimepicker'),
  plain_text_input: input('plain_text_input'),
  number_input: input('number_input'),
  email_text_input: input('email_text_input'),
  url_text_input: input('url_text_input'),
};

function elementAt(value: unknown, path: string, projection: Projection): DisplayElement | undefined {
  if (!isObject(value) || typeof value.type !== 'string' || !Object.hasOwn(ELEMENTS, value.type)) return undefined;
  return ELEMENTS[value.type as DisplayElement['type']](value, path as ControlToken, projection);
}

function elementsAt(value: unknown, path: string, projection: Projection): DisplayElement[] {
  return list(value).map((element, index) => elementAt(element, `${path}.${index}`, projection)).filter(present);
}

function cells(value: unknown, projection: Projection): DisplayCell[][] {
  return list(value).map((row) => list(row).map((cell): DisplayCell => {
    const text = isObject(cell) ? label(cell.text, projection) ?? '' : '';
    return isObject(cell) && cell.type === 'raw_number' ? { text, number: true } : { text };
  }));
}

function card(block: Json, path: string, projection: Projection): DisplayCard | undefined {
  const title = textObject(block.title, projection);
  if (!title) return undefined;
  const hero = isObject(block.hero_image) ? block.hero_image : undefined;
  const src = adminImageUrl(hero?.image_url);
  const actions = elementsAt(block.actions, `${path}.actions`, projection);
  return {
    type: 'card', title,
    ...optional('subtitle', textObject(block.subtitle, projection)),
    ...optional('body', textObject(block.body, projection)),
    ...optional('subtext', textObject(block.subtext, projection)),
    ...(hero ? { image: {
      alt: label(hero.alt_text, projection) ?? '',
      ...(src ? { src } : optional('href', webUrl(hero.image_url)?.href)),
    } } : {}),
    ...(actions.length ? { actions } : {}),
  };
}

const CHART_TYPES = ['pie', 'bar', 'line', 'area'] as const;

function chart(value: unknown, projection: Projection): DisplayChart | undefined {
  if (!isObject(value)) return undefined;
  const type = oneOf(value.type, CHART_TYPES);
  if (!type) return undefined;
  const points = (entries: unknown) => list(entries).filter(isObject);
  const amounts = (entries: unknown) => points(entries).map((point) => finite(point.value) ?? 0);
  if (type === 'pie') {
    return {
      type,
      categories: points(value.segments).map((segment) => label(segment.label, projection) ?? ''),
      series: [{ name: '', values: amounts(value.segments) }],
    };
  }
  const axis = isObject(value.axis_config) ? value.axis_config : {};
  return {
    type,
    categories: list(axis.categories).map((category) => label(category, projection)).filter(present),
    series: list(value.series).filter(isObject).map((series) => ({ name: label(series.name, projection) ?? '', values: amounts(series.data) })),
    ...optional('x_label', label(axis.x_label, projection)),
    ...optional('y_label', label(axis.y_label, projection)),
  };
}

type BlockProjector = (block: Json, path: string, projection: Projection) => DisplayBlock | undefined;

const BLOCKS: Record<DisplayBlock['type'], BlockProjector> = {
  markdown: (block, _path, projection) => {
    const text = typeof block.text === 'string' ? withNames(block.text, projection) : '';
    return text ? { type: 'markdown', text } : undefined;
  },
  section: (block, path, projection) => {
    const text = textObject(block.text, projection);
    const fields = list(block.fields).map((field) => textObject(field, projection)).filter(present);
    const accessory = elementAt(block.accessory, `${path}.accessory`, projection);
    if (!text && !fields.length && !accessory) return undefined;
    return { type: 'section', ...optional('text', text), ...(fields.length ? { fields } : {}), ...optional('accessory', accessory) };
  },
  context: (block, _path, projection) => {
    const elements = list(block.elements).map((element) => textObject(element, projection)).filter(present);
    return elements.length ? { type: 'context', elements } : undefined;
  },
  actions: (block, path, projection) => {
    const elements = elementsAt(block.elements, `${path}.elements`, projection);
    return elements.length ? { type: 'actions', elements } : undefined;
  },
  input: (block, path, projection) => {
    const label = textObject(block.label, projection);
    const element = elementAt(block.element, `${path}.element`, projection);
    if (!label || !element) return undefined;
    return {
      type: 'input', label, element,
      ...optional('hint', textObject(block.hint, projection)),
      ...(block.optional === true ? { optional: true as const } : {}),
    };
  },
  table: (block, _path, projection) => {
    const rows = cells(block.rows, projection);
    if (!rows.length) return undefined;
    return {
      type: 'table', rows,
      columns: list(block.column_settings).map((column) => (isObject(column) ? {
        ...optional('align', oneOf(column.align, ['left', 'center', 'right'])),
        ...(typeof column.is_wrapped === 'boolean' ? { wrap: column.is_wrapped } : {}),
      } : {})),
    };
  },
  data_table: (block, _path, projection) => {
    const caption = label(block.caption, projection) ?? '';
    const rows = cells(block.rows, projection);
    if (!caption && !rows.length) return undefined;
    return { type: 'data_table', caption, rows, page_size: finite(block.page_size) ?? 10, row_header: finite(block.row_header_column_index) ?? 0 };
  },
  card,
  carousel: (block, path, projection) => {
    const elements = list(block.elements)
      .map((entry, index) => (isObject(entry) && entry.type === 'card' ? card(entry, `${path}.elements.${index}`, projection) : undefined))
      .filter(present);
    return elements.length ? { type: 'carousel', elements } : undefined;
  },
  container: (block, path, projection) => {
    const title = textObject(block.title, projection);
    if (!title) return undefined;
    projection.containerDepth += 1;
    const blocks = projection.containerDepth >= MAX_CONTAINER_DEPTH ? [] : blocksAt(block.child_blocks, `${path}.child_blocks`, projection);
    projection.containerDepth -= 1;
    return {
      type: 'container', title,
      ...(block.is_collapsible === true ? { collapsible: true as const } : {}),
      ...(block.default_collapsed === true ? { collapsed: true as const } : {}),
      blocks,
    };
  },
  data_visualization: (block, _path, projection) => {
    const drawn = chart(block.chart, projection);
    return drawn ? { type: 'data_visualization', title: label(block.title, projection) ?? '', chart: drawn } : undefined;
  },
};

function blocksAt(value: unknown, path: string, projection: Projection): DisplayBlock[] {
  return list(value).map((block, index) => {
    if (!isObject(block) || typeof block.type !== 'string' || !Object.hasOwn(BLOCKS, block.type)) return undefined;
    return BLOCKS[block.type as DisplayBlock['type']](block, path ? `${path}.${index}` : String(index), projection);
  }).filter(present);
}

/**
 * A stream as Slack shows it: markdown text joined in order, and each task's
 * latest state with its details appended. Text is joined before it is read,
 * so a mention split between two chunks is still one mention.
 */
function stream(chunks: readonly unknown[], projection: Projection): Pick<DisplayMessage, 'markdown' | 'tasks'> {
  let markdown = '';
  const tasks = new Map<string, DisplayTask>();
  const details = new Map<string, string>();
  for (const chunk of chunks) {
    if (!isObject(chunk)) continue;
    if (chunk.type === 'markdown_text' && markdown.length < MAX_TEXT) markdown += string(chunk.text) ?? '';
    if (chunk.type !== 'task_update' || typeof chunk.id !== 'string') continue;
    const before = tasks.get(chunk.id);
    const written = details.get(chunk.id) ?? '';
    if (written.length < MAX_TEXT) details.set(chunk.id, written + (string(chunk.details) ?? ''));
    tasks.set(chunk.id, {
      title: label(chunk.title, projection) || before?.title || '',
      status: oneOf(chunk.status, ['pending', 'in_progress', 'complete', 'error']) ?? before?.status ?? 'pending',
    });
  }
  for (const [id, task] of tasks) {
    const text = withNames(details.get(id) ?? '', projection);
    if (text) task.details = text;
  }
  return {
    ...(tasks.size ? { tasks: [...tasks.values()] } : {}),
    ...(markdown ? { markdown: withNames(markdown, projection) } : {}),
  };
}

function projection(options: DisplayOptions): Projection {
  return { options, names: [], nameIndex: new Map(), textLeft: MAX_TEXT, containerDepth: 0 };
}

const REACTION = /^[a-z0-9_+'-]{1,64}(?:::skin-tone-[2-6])?$/;

/** A stored message is recorded JSON: each field is read by its type here, whatever the interface says. */
export function displayMessage(message: StoredSlackMessage, options: DisplayOptions): DisplayMessage {
  const stored: Json = isObject(message) ? message : {};
  const state = projection(options);
  const streamed = stream(list(stored.chunks), state);
  const blocks = blocksAt(stored.blocks, '', state);
  const drawn = blocks.length > 0 || streamed.markdown !== undefined || streamed.tasks !== undefined;
  const text = string(stored.text);
  const ts = string(stored.ts);
  const at = Math.floor(Number(ts) * 1000);
  const reactions = list(stored.reactions).map(string).filter(present).filter((name) => REACTION.test(name));
  const files = list(stored.files).flatMap((file): DisplayFile[] => {
    if (!isObject(file) || typeof file.id !== 'string' || finite(file.size) === undefined) return [];
    const type = /^[a-z]+\/[a-z0-9.+-]{1,100}$/.test(string(file.type) ?? '') ? String(file.type) : 'application/octet-stream';
    return [{
      name: string(file.name) ?? '', type, size: Number(file.size), token: file.id,
      ...(INLINE_IMAGE_TYPES.includes(type) ? { image: true as const } : {}),
    }];
  });
  return {
    from: stored.from === 'person' ? 'person' : 'agent',
    sender: {
      name: label(stored.username, state) ?? '',
      ...optional('avatar', adminAvatarUrl(
        options.agentAvatar && stored.icon_url === options.agentAvatar.published ? options.agentAvatar.served : stored.icon_url,
        options.selfOrigin,
      )),
    },
    ...(ts && Number.isFinite(at) ? { at } : {}),
    ...(stored.streaming === true ? { streaming: true as const } : {}),
    ...streamed,
    ...(blocks.length ? { blocks } : {}),
    ...(!drawn && text !== undefined
      ? { text: stored.mrkdwn === false
          ? { type: 'plain_text' as const, text: literal(text, state), emoji: false as const }
          : { type: 'mrkdwn' as const, text: withNames(text, state) } }
      : {}),
    ...(reactions.length ? { reactions } : {}),
    ...(files.length ? { files } : {}),
    names: state.names,
  };
}

/** A recorded modal view, by the same allowlist as a message: its `callback_id` and `private_metadata` stay on the server. */
export function displayModal(view: unknown, options: DisplayOptions): DisplayModal {
  const stored: Json = isObject(view) ? view : {};
  const state = projection(options);
  return {
    ...optional('title', plainText(stored.title, state)),
    ...optional('submit', plainText(stored.submit, state)),
    ...optional('close', plainText(stored.close, state)),
    blocks: blocksAt(stored.blocks, '', state),
    names: state.names,
  };
}

/** The Slack ids a message mentions, so the read route can resolve their names in one pass before projecting. */
export function mentionedIds(message: StoredSlackMessage): Record<DisplayName['kind'], string[]> {
  const seen: Record<DisplayName['kind'], string[]> = { user: [], channel: [], group: [] };
  const record = (kind: DisplayName['kind']) => (id: string) => {
    seen[kind].push(id);
    return undefined;
  };
  displayMessage(message, { names: { user: record('user'), channel: record('channel'), group: record('group') } });
  return seen;
}

function issuedTokens(value: unknown, issued = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const entry of value) issuedTokens(entry, issued);
  } else if (isObject(value)) {
    for (const [key, entry] of Object.entries(value)) {
      if (key === 'token' && typeof entry === 'string') issued.add(entry);
      else issuedTokens(entry, issued);
    }
  }
  return issued;
}

/**
 * The recorded element a control token names, or `undefined` for a token the
 * projection of these blocks does not issue. The caller checks first that
 * the token's message revision is still current.
 */
export function resolveControl(blocks: readonly unknown[] | undefined, token: string): Json | undefined {
  const state = projection({ names: { user: () => undefined, channel: () => undefined, group: () => undefined } });
  if (!issuedTokens(blocksAt(blocks, '', state)).has(token)) return undefined;
  // An issued token is a path the projection walked, so each step exists.
  return token.split('.').reduce<unknown>((at, key) => (at as Json)[key], blocks) as Json;
}

/** Every Slack type the projection draws. The renderer lists the same; tests/web-chat-inventory.test.ts keeps them equal. */
export const DISPLAY_TYPES = {
  blocks: Object.keys(BLOCKS),
  elements: Object.keys(ELEMENTS),
  text: ['mrkdwn', 'plain_text'],
  cells: ['raw_text', 'raw_number'],
  charts: CHART_TYPES,
  chunks: ['markdown_text', 'task_update'],
} as const satisfies Record<string, readonly string[]>;
