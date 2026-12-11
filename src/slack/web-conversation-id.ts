/**
 * A web conversation's channel id: `Dweb_` and 16 lowercase base32
 * characters. Slack ids are upper case, so it names no Slack conversation.
 */
const WEB_CHANNEL_ID = /^Dweb_[a-z2-7]{16}$/;

export function isWebChannelId(channelId: string): boolean {
  return WEB_CHANNEL_ID.test(channelId);
}
