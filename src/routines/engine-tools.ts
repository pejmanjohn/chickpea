import { useTool } from '@flue/runtime';
import * as v from 'valibot';

import { SAVED_IMAGE_ID, type ImageOutputStore } from '../images/output-store.ts';
import { reserveFileRead } from '../slack/slack-file-tool.ts';
import { READ_SLACK_FILE_TOOL_NAME } from '../slack/thread-files.ts';

/** A schedule can inspect a saved variation, but has no Slack upload manifest. */
export function savedImageReader() {
  const calls = new Set<string>();
  return (read: ImageOutputStore['read']) => useTool({
    name: READ_SLACK_FILE_TOOL_NAME,
    description: 'To inspect another generated variation, pass its savedImage handle as file with view: true.',
    input: v.strictObject({ file: v.pipe(v.string(), v.regex(SAVED_IMAGE_ID)), view: v.literal(true) }),
    async run({ data, toolCallId }) {
      const refusal = reserveFileRead(calls, toolCallId);
      if (refusal) return refusal;
      const { viewSavedPicture } = await import('../slack/view-slack-picture.ts');
      return viewSavedPicture(read, data.file, toolCallId);
    },
  });
}

export const scheduledWorkspace = {
  lifetime: 'Each scheduled run starts with a fresh coding workspace. Its files are destroyed when the run ends. Push branches or attach files before finishing. Never store secrets in it.',
  description: 'Clone, run, build, test, and verify repository changes in this scheduled run.',
  names: 'Give each workspace a name with `workspace` (default `main`). Use `workspace_list` to check which are open. At most two can be open at once. Close one with `workspace_close` before opening a third.',
  list: 'List the coding workspaces used in this run and whether they are open or running. Never starts a container.',
  close: 'Close a coding workspace to free a slot. Reopen by name within this run to reuse its files. Pass discard: true to destroy it immediately.',
};
