import type { Args, Data } from '../interactive.ts';
import { Notice } from '../interactive.ts';

type Setup = Data<'get_agent_setup'>;
export type Schedule = Setup['schedules'][number];
export type Checklist = Setup & { name: string; agentId: string; avatarUrl?: string | undefined };

export async function checklist(
  first: Checklist,
  read: (args: Args<'get_agent_setup'>) => Promise<Setup>,
): Promise<Checklist> {
  const { agentId, version } = first;
  const schedules: Schedule[] = [];
  const changed = () => new Notice('The checklist changed. Refresh to review it again.');
  async function next(args: Args<'get_agent_setup'>) {
    const page = await read(args);
    if (!version || page.version !== version || page.status !== first.status) throw changed();
    return page;
  }
  let page: Setup = first;
  let offset = 0;
  for (;;) {
    for (const item of page.schedules) {
      if (schedules.some(s => s.key === item.key)) throw changed();
      let { task, nextTaskOffset } = item;
      while (nextTaskOffset !== undefined) {
        if (!task || nextTaskOffset !== Array.from(task).length) throw changed();
        const more = await next({ agentId, key: item.key, taskOffset: nextTaskOffset });
        const part = more.schedules[0];
        if (part?.key !== item.key || !part.task) throw changed();
        task += part.task;
        nextTaskOffset = part.nextTaskOffset;
      }
      schedules.push({ ...item, task, nextTaskOffset: undefined });
    }
    if (page.nextOffset === undefined) break;
    if (page.nextOffset <= offset || page.nextOffset !== schedules.length) throw changed();
    offset = page.nextOffset;
    page = await next({ agentId, offset });
  }
  return { ...first, schedules, nextOffset: undefined };
}

export function cadence({ cron, timezone, post }: Schedule) {
  const match = /^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5|[0-7])$/.exec(cron);
  let when = cron;
  if (match) {
    const [, minute, hour, days] = match;
    const day = days === '*' ? 'Daily' : days === '1-5' ? 'Weekdays' :
      ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays'][Number(days) % 7];
    when = day + ' at ' + (Number(hour) % 12 || 12) + ':' + minute!.padStart(2, '0') + (Number(hour) < 12 ? ' AM' : ' PM');
  }
  const timeZones: Record<string, string> = {
    'America/Los_Angeles': 'Pacific', 'America/Denver': 'Mountain', 'America/Chicago': 'Central', 'America/New_York': 'Eastern',
  };
  return [when, timeZones[timezone] ?? timezone, post === 'always' ? 'Post every run' : 'Post when changed'].join(' · ');
}
