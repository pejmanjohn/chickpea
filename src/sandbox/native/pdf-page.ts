import { MAX_ENGINE_IMAGE_BYTES } from './practice-worker.ts';

/** The helper emits one baseline, three-component JPEG with a single scan. */
export function pageJpeg(data: unknown): data is Uint8Array {
  if (!(data instanceof Uint8Array) || data.length > MAX_ENGINE_IMAGE_BYTES) return false;
  const word = (at: number) => data[at]! * 256 + data[at + 1]!;
  if (word(0) !== 0xffd8 || word(data.length - 2) !== 0xffd9) return false;
  let frame = false, quantization = false, huffman = false;
  for (let i = 2; i + 4 < data.length - 2;) {
    if (data[i] !== 255) return false;
    const marker = data[i + 1];
    const length = word(i + 2);
    const next = i + length + 2;
    if (length < 2 || next >= data.length - 2) return false;
    switch (marker) {
      case 0xe0: break;
      case 0xdb:
        if (length < 67 || (length - 2) % 65) return false;
        for (let k = i + 4; k < next; k += 65) if (data[k]! > 3) return false;
        quantization = true;
        break;
      case 0xc4: {
        if (length < 20) return false;
        for (let k = i + 4; k < next;) {
          if (k + 17 >= next || (data[k]! & 0xec)) return false;
          let symbols = 0;
          for (let n = 1; n <= 16; n++) symbols += data[k + n]!;
          k += 17 + symbols;
          if (!symbols || symbols > 256 || k > next) return false;
        }
        huffman = true;
        break;
      }
      case 0xc0: {
        const height = word(i + 5), width = word(i + 7);
        if (frame || length !== 17 || data[i + 4] !== 8 || data[i + 9] !== 3 ||
            !height || !width || height > 1568 || width > 1568) return false;
        frame = true;
        break;
      }
      case 0xda:
        if (!frame || !quantization || !huffman || length !== 12 || data[i + 4] !== 3) return false;
        // Inside entropy data a literal FF must be stuffed. No following frame or trailing payload.
        for (let j = next; j < data.length - 2; j++) if (data[j] === 255 && data[++j] !== 0) return false;
        return true;
      default: return false;
    }
    i = next;
  }
  return false;
}

export const PAGE_RESULT_HEADER = 'x-chickpea-page-result';
export const PAGE_OUTCOMES = ['ok', 'refused_call', 'blank', 'no_memory', 'no_ready', 'unproven', 'bad_output',
  'timeout', 'stopped', 'signal', 'invalid'] as const;
export type PageOutcome = typeof PAGE_OUTCOMES[number];
/** Which isolation check refused the helper: a /proc status field name or a fixed seccomp word. */
export const PROOF_CHECKS = ['Uid', 'Gid', 'Groups', 'NoNewPrivs', 'CapInh', 'CapPrm', 'CapEff', 'CapBnd', 'CapAmb',
  'seccomp_mode', 'filters_absent', 'filters_count'] as const;
export type ProofCheck = typeof PROOF_CHECKS[number];
export type PageResult = { outcome: PageOutcome; ms: number; bytes: number; code?: number; nr?: number; proof?: ProofCheck };

const LIMITS = { ms: 600_000, bytes: 2 * MAX_ENGINE_IMAGE_BYTES, code: 255, nr: 4095 };
type Field = keyof typeof LIMITS;
const fields = (result: PageResult) => (Object.keys(LIMITS) as Field[]).filter(name => result[name] !== undefined);
const integer = (value: unknown, max: number): value is number => Number.isSafeInteger(value) && value as number >= 0 && value as number <= max;
const valid = (result: PageResult) => PAGE_OUTCOMES.includes(result.outcome) &&
  fields(result).every(name => integer(result[name], LIMITS[name])) && (result.nr === undefined || result.outcome === 'refused_call') &&
  (result.proof === undefined || (result.outcome === 'unproven' && PROOF_CHECKS.includes(result.proof)));

/** One render's bounded status for the companion: fixed names and integers only. */
export function formatPageResult(result: PageResult) {
  if (!valid(result)) return;
  return ['outcome=' + result.outcome, ...fields(result).map(name => name + '=' + result[name]),
    ...(result.proof ? ['proof=' + result.proof] : [])].join(';');
}

/** Anything outside the fixed names and ranges is unreadable as a whole. A proof word this version does not know is left out. */
export function parsePageResult(header: string | null): PageResult | 'unreadable' | undefined {
  if (header === null) return;
  const parsed: Record<string, string | number> = {};
  for (const part of header.split(';')) {
    const match = /^(outcome|ms|bytes|code|nr)=([a-z_]{1,16}|0|[1-9]\d{0,8})$/.exec(part) ?? /^(proof)=([A-Za-z_]{1,16})$/.exec(part);
    if (!match || match[1]! in parsed) return 'unreadable';
    parsed[match[1]!] = match[1] === 'outcome' || match[1] === 'proof' ? match[2]! : Number(match[2]);
  }
  const { outcome, ms, bytes, code, nr, proof } = parsed;
  if (proof !== undefined && outcome !== 'unproven') return 'unreadable';
  const known = PROOF_CHECKS.includes(proof as ProofCheck);
  const result = { outcome, ms, bytes, ...(code === undefined ? {} : { code }), ...(nr === undefined ? {} : { nr }),
    ...(known ? { proof } : {}) } as PageResult;
  return typeof outcome === 'string' && ms !== undefined && bytes !== undefined && valid(result) ? result : 'unreadable';
}
