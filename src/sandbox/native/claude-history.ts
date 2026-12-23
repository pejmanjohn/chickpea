import { introduction, type ThreadHistory } from './thread-history.ts';

export function claudeHistory({ omitted, items }: ThreadHistory) {
  const data = JSON.stringify(items).replaceAll('&', '\\u0026').replaceAll('<', '\\u003c').replaceAll('>', '\\u003e');
  return introduction(omitted) + '\n<prior_work>\n' + data + '\n</prior_work>\n\n';
}
