/**
 * The settings a run keeps under its run key: its Slack write ledgers and
 * receipts. A turn's go when its turn job is purged, a scheduled
 * occurrence's when its run is.
 */
export const RUN_RECEIPT_KEY_PREFIXES = ['slack_lists.writes.v1:', 'slack_group_dm.v1:', 'slack_channel_create.v1:'] as const;
