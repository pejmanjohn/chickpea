// Hygiene runs on archive bytes before npm install. Mask comments and quoted
// text, retaining template substitutions and line numbers for diagnostics.
function maskLiterals(source) {
  const blank = value => value.replace(/[^\n]/g, ' ');
  return source.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\[\s\S]|[^'\\])*'|"(?:\\[\s\S]|[^"\\])*"|`(?:\\[\s\S]|[^`\\])*`/g, token => {
    if (!token.startsWith('`')) return blank(token);
    return token.split(/(\$\{(?:[^{}]|\{[^{}]*\})*\})/).map((part, i) => i % 2 ? part : blank(part)).join('');
  });
}

const LOG = /\b(?:console|logger|log|sink)\s*\??\.\s*(?:warn|info|error|log|debug|trace|dir|dirxml|assert|table|group|groupCollapsed)\s*(?:\?\.)?\s*\(|\bconsole\s*\[[^\]]+\]\s*\(/g;
const RAW_DETAIL = /\bsanitizeError\s*\(|\.\s*(?:message|stack)\b(?!\s*[!=]==?)|\bnew\s*\w*Error\s*\(|\.\s*error\s*(?=[,})+\]]|$)/;

// Match argument values, object shorthand, spreads and interpolation,
// leaving projections like errorFacts(err) and keys like {error: kind} alone.
function rawValue(names) {
  const identifier = String.raw`(?:${[...names].join('|')}|\w+(?:Err|Error))`;
  const before = String.raw`(?:^|[,{?:=+|&\[]|\.\.\.|\b(?:JSON\.stringify|String)\s*\()\s*\(*\s*`;
  const after = String.raw`\s*(?=[,})+|&\]]|$|\?*\.\s*(?:name|toString)\b|as\s)`;
  return new RegExp(before + identifier + after + String.raw`|\?\s*${identifier}\s*:`);
}

export function runtimeErrorLogFindings(contents) {
  const findings = [];
  for (const [path, bytes] of contents) {
    if (!/^src\/.*\.[cm]?[jt]sx?$/.test(path)) continue;
    const source = bytes.toString('utf8');
    if (!/\b(?:console|logger|log|sink)\b/.test(source)) continue;
    const code = maskLiterals(source.replace(/\[\s*['"](message|stack)['"]\s*\]/g, '.$1'))
      // These projections accept raw fields and return bounded facts.
      .replace(/\b(?:errorFacts|errorKind|slackCode|fixedMessageDigest|serializedProviderFailure)\s*\([^()]*\)/g,
        value => value.replace(/[^\n]/g, ' '));
    const names = new Set(['e', 'err', 'error', 'caught']);
    for (const [, name] of code.matchAll(/\bcatch\s*\(\s*\(?\s*(\w+)/g)) names.add(name);
    // Follow local assignments like "const detail = err.message" too. Only
    // consider the latest declaration before the call, never object keys.
    const raw = rawValue(names);
    const assignments = [...code.matchAll(/\b(?:const|let|var)\s+(\w+)\s*=\s*([^;\n]+)/g)];
    const aliases = new Set(names);
    let cursor = 0;
    for (const match of code.matchAll(LOG)) {
      while (cursor < assignments.length && assignments[cursor].index < match.index) {
        const [, name, value] = assignments[cursor++];
        if (RAW_DETAIL.test(value) || raw.test(value)) aliases.add(name);
        else if (!names.has(name)) aliases.delete(name);
      }
      let depth = 1;
      const start = match.index + match[0].length;
      let end = start;
      for (; depth && end < code.length; end++) {
        if (code[end] === '(') depth++;
        else if (code[end] === ')') depth--;
      }
      const args = code.slice(start, end - 1);
      if (!RAW_DETAIL.test(args) && !rawValue(aliases).test(args)) continue;
      findings.push(`${path}:${code.slice(0, match.index).split('\n').length}: project the failure with errorFacts before logging`);
    }
  }
  return findings;
}
