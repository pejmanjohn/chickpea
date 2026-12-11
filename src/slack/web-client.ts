import {
  WebAPIPlatformError,
  WebClient,
  WebClientEvent,
  type FilesUploadV2Arguments,
  type WebAPICallResult,
} from '@slack/web-api';

import { isCloudflareTarget } from '../config/runtime-target.ts';
import { webConversationRefusal } from './web-conversation-id.ts';

/**
 * `rejectRateLimitedCalls`: a rate-limited call fails at once instead of waiting out Retry-After. `timeoutMs`: how
 * long a call may take, ten seconds unless given.
 */
export interface SlackWebClientOptions { rejectRateLimitedCalls?: boolean; timeoutMs?: number; onRateLimited?(): void }

/**
 * Every SDK method funnels through `apiCall`, except `files.uploadV2`, which
 * sends the file's bytes before the call that names its channel.
 */
class WireGuardedWebClient extends WebClient {
  override async apiCall(method: string, options?: Record<string, unknown>): Promise<WebAPICallResult> {
    refuseWebConversation(options, method);
    return super.apiCall(method, options);
  }

  /** Each `file` is uploaded as bytes, unread. */
  override async filesUploadV2(options: FilesUploadV2Arguments): ReturnType<WebClient['filesUploadV2']> {
    const uploads = (options as { file_uploads?: object[] }).file_uploads;
    refuseWebConversation({
      ...options, file: undefined, file_uploads: uploads?.map((upload) => ({ ...upload, file: undefined })),
    });
    return super.filesUploadV2(options);
  }
}

/** The SDK sends an absolute URL given as the method as is, so it is checked too. */
function refuseWebConversation(args: unknown, method?: string): void {
  const error = webConversationRefusal(args) ?? webConversationRefusal(method);
  if (error) throw new WebAPIPlatformError({ ok: false, error });
}

/** Build an identity-specific client shared by admission and execution. The
 * fetch wrapper avoids workerd's receiver check, and `manual` replaces the
 * SDK's unsupported `redirect: error` edge value. Slack calls never redirect.
 * Retries stay adapter-owned and every request has a fixed timeout. */
export function createSlackWebClient(botToken: string | undefined, options: SlackWebClientOptions = {}): WebClient {
  const slackApiUrl = process.env.SLACK_API_URL;
  const client = new WireGuardedWebClient(botToken, {
    retryConfig: { retries: 0 },
    timeout: options.timeoutMs ?? 10_000,
    ...(options.rejectRateLimitedCalls ? { rejectRateLimitedCalls: true } : {}),
    fetch: (input, init) => {
      const patchedInit =
        isCloudflareTarget() && init?.redirect === 'error'
          ? { ...init, redirect: 'manual' as RequestRedirect }
          : init;
      return globalThis.fetch(input, patchedInit);
    },
    ...(slackApiUrl ? { slackApiUrl } : {}),
  });
  if (options.onRateLimited) client.on(WebClientEvent.RATE_LIMITED, options.onRateLimited);
  return client;
}
