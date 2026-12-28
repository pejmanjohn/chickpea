import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const pinFile = 'src/sandbox/native/cli-pins.json';
export const stable = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

// Keep literal build inputs so the same pins produce byte-identical images and daemon bundles.
export function generatedEngines(root, pins) {
  const read = file => readFileSync(join(root, file), 'utf8');
  const claude = pins['claude-code'], codex = pins.codex;
  for (const pin of [claude, codex]) {
    if (!stable.test(pin.version) || ![pin.archive, pin.binary].every(hash => /^[a-f0-9]{64}$/.test(hash))) {
      throw new Error('Invalid engine pin');
    }
  }
  const docker = 'engine-image/Dockerfile';
  const spec = 'src/sandbox/native/engine-spec.ts';
  const driver = 'src/sandbox/native/codex-driver.ts';
  function render(file, fields) {
    let text = read(file);
    for (const [pattern, value] of fields) {
      if (!pattern.test(text)) throw new Error('Missing engine pin in ' + file);
      text = text.replace(pattern, () => value);
    }
    return text;
  }
  return {
    [docker]: render(docker, [
      [/claude-code-linux-x64-[\d.]+\.tgz/, 'claude-code-linux-x64-' + claude.version + '.tgz'],
      [/codex-[\d.]+-linux-x64\.tgz/, 'codex-' + codex.version + '-linux-x64.tgz'],
      [/[a-f0-9]{64}(?=  \/tmp\/cc\.tgz")/, claude.archive],
      [/[a-f0-9]{64}(?=  \/tmp\/codex\.tgz")/, codex.archive],
      [/[a-f0-9]{64}(?=  \/opt\/chickpea\/engine\/claude\/claude")/, claude.binary],
      [/[a-f0-9]{64}(?=  \/opt\/chickpea\/engine\/codex\/bin\/codex")/, codex.binary],
    ]),
    [spec]: render(spec, [
      [/(?<=export const CLAUDE_VERSION = ')[\d.]+(?=';)/, claude.version],
      [/(?<=export const CODEX_VERSION = ')[\d.]+(?=';)/, codex.version],
    ]),
    [driver]: render(driver, [[/(?<=userAgent.startsWith\('chickpea\/)[\d.]+(?= ')/, codex.version]]),
  };
}

export function checkedPins(root) {
  const pins = JSON.parse(readFileSync(join(root, pinFile), 'utf8'));
  for (const [file, text] of Object.entries(generatedEngines(root, pins))) {
    if (readFileSync(join(root, file), 'utf8') !== text) throw new Error('Stale engine pin in ' + file);
  }
  return pins;
}
