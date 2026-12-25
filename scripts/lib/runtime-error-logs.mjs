// Hygiene runs on archive bytes before npm install. Mask comments and quoted
// text, retaining template substitutions and line numbers for diagnostics.
function maskLiterals(source) {
  const blank = value => value.replace(/[^\n]/g, ' ');
  return source.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\[\s\S]|[^'\\])*'|"(?:\\[\s\S]|[^"\\])*"|`(?:\\[\s\S]|[^`\\])*`/g, token => {
    if (!token.startsWith('`')) return blank(token);
    return token.split(/(\$\{(?:[^{}]|\{[^{}]*\})*\})/).map((part, i) => i % 2 ? part : blank(part)).join('');
  });
}

const METHODS = 'warn|info|error|log|debug|trace|dir|dirxml|assert|table|group|groupCollapsed';

function logCalls(code) {
  const objects = ['console', 'logger', 'log', 'sink'];
  const calls = ['emit'];
  for (const [, alias, method] of code.matchAll(/\b(\w+)\s*=\s*console\b(?:\s*\.\s*(\w+))?/g)) {
    (method ? calls : objects).push(alias);
  }
  for (const [, fields] of code.matchAll(/\{([^{}]+)\}\s*=\s*console\b/g)) {
    for (const field of fields.split(',')) calls.push(field.split(':').at(-1).trim());
  }
  const receivers = objects.join('|');
  const direct = calls.filter(name => /^\w+$/.test(name)).join('|');
  return new RegExp(String.raw`\b(?:(?:${receivers})\s*(?:\??\.\s*(?:${METHODS})|\[[^\]]+\])|(?:${direct}))\s*(?:\?\.)?\s*\(`, 'g');
}

const RAW_DETAIL = /\bsanitizeError\s*\(|\.\s*(?:message(?!\s*\??\.\s*ts\b)|stack)\b(?!\s*[!=]==?)|\bnew\s*\w*Error\s*\(|\.\s*error\s*(?=[,})+\]]|$)/;

// Match argument values, object shorthand, spreads and interpolation,
// leaving projections like errorFacts(err) and keys like {error: kind} alone.
function rawValue(names, inLog = true) {
  const identifier = String.raw`(?:${[...names].join('|')}|\w+(?:Err|Error))`;
  const call = inLog ? String.raw`\b\w+\s*(?:\?\.)?\s*\(` : String.raw`\b(?:JSON\.stringify|String|inspect)\s*\(`;
  const before = String.raw`(?:^|[,{?:=+|&\[]|\.\.\.|${call})\s*\(*\s*`;
  const after = String.raw`\s*(?!\)\s*=>)(?=[,})+|&\]]|$|\?*\.\s*toString\b|as\s(?!\{\s*status\??:\s*number\s*\}\)\.status\b))`;
  const named = String.raw`\b(?:${[...names].join('|')})\s*\??\.\s*name\b`;
  return new RegExp(before + identifier + after + String.raw`|\?\s*${identifier}\s*:|${named}`);
}

const PROJECTIONS = [
  'errorFacts', 'safeErrorCode', 'errorWithFrames', 'errorKind', 'slackCode', 'serializedProviderFailure',
  'settlementFailureFacts', 'attemptFailureFacts',
  'slackPresentationRepairFailureCode', 'safeSlackErrorCode', 'slackEffectOutcome', 'sinkFailureCode',
  'attemptEndReason', 'agentFailureSafeCode', 'gatewayDeliveryFailureReason', 'isRetryableDependencyFailure',
  'loggedReceiptCode', 'mcpDebugText',
];
const projected = new RegExp(String.raw`\b(?:${PROJECTIONS.join('|')})\s*\((?:[^()]|\([^()]*\))*\)`, 'g');

export function runtimeErrorLogFindings(contents) {
  const findings = [];
  for (const [path, bytes] of contents) {
    if (!/^src\/.*\.[cm]?[jt]sx?$/.test(path)) continue;
    const source = bytes.toString('utf8');
    if (!/\b(?:console|logger|log|sink|emit)\b/.test(source)) continue;
    const code = maskLiterals(source.replace(/\[\s*['"](message|stack)['"]\s*\]/g, '.$1'))
      // These projections accept raw fields and return bounded facts.
      .replace(projected, value => value.replace(/[^\n]/g, ' '));
    const names = new Set(['e', 'err', 'error', 'caught']);
    for (const [, name] of code.matchAll(/\bcatch\s*\(\s*\(?\s*(\w+)/g)) names.add(name);
    for (const [, fields, from] of code.matchAll(/(?:\bcatch\s*\(\s*|\b(?:const|let|var)\s+)\{([^{}]+)\}\s*(?:=\s*(\w+))?/g)) {
      if (from && !names.has(from)) continue;
      for (const [, field, alias] of fields.matchAll(/\b(message|stack)\b(?:\s*:\s*(\w+))?/g)) names.add(alias ?? field);
    }
    // Follow local assignments like "const detail = err.message" too. Only
    // consider the latest assignment before the call, never object keys.
    const raw = rawValue(names, false);
    const assignments = [...code.matchAll(/(?<![.\w])(\w+)\s*=(?!=|>)\s*([^;\n]+)/g)];
    const aliases = new Set(names);
    let cursor = 0;
    for (const match of code.matchAll(logCalls(code))) {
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
