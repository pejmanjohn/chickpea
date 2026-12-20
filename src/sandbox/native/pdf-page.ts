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
