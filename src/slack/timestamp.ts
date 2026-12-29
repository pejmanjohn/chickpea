/** Convert a Slack `ts` value to epoch milliseconds, or null when unusable. */
export function slackTimestampMs(value: string): number | null {
  if (!/^\d+(?:\.\d+)?$/.test(value)) return null;
  const milliseconds = Math.floor(Number(value) * 1_000);
  return Number.isSafeInteger(milliseconds) && milliseconds >= 0 ? milliseconds : null;
}

/** Compare Slack timestamps in integer microseconds without rounding. */
export function slackTimestampUnits(timestamp: string): bigint | null {
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(timestamp);
  if (!match?.[1]) return null;
  return BigInt(match[1]) * 1_000_000n + BigInt((match[2] ?? '').padEnd(6, '0'));
}
