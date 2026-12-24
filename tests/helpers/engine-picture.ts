import type { TestContext } from 'node:test';
import { configureHostedBrowser, resetHostedBrowserForTests } from '../../src/config/hosted-browser.ts';
import { BrowserPage } from '../../src/browser/page.ts';
import { CdpClient } from '../../src/browser/cdp.ts';
import { BrowserTurnSession } from '../../src/browser/turn-session.ts';
import { FakeCdpSocket } from './fake-cdp-socket.ts';

/** An open public page. The real browser tool captures its viewport over CDP. */
export function openPicturePage(t: TestContext, bytes: () => Buffer) {
  const socket = new FakeCdpSocket();
  socket.responders.set('Page.captureScreenshot', () => ({ result: { data: bytes().toString('base64') } }));
  const page = new BrowserPage(new CdpClient(socket), 'page', { mayHoldSecret: false });
  t.mock.getter(BrowserTurnSession.prototype, 'active', () => true);
  t.mock.method(BrowserTurnSession.prototype, 'ensure', async () => ({ page, sessionId: 'page' }));
  return socket;
}

export const look = { name: 'browser_look', args: { question: 'What color is the circle?' } };

export function enableHostedBrowser(t: TestContext) {
  t.after(resetHostedBrowserForTests);
  configureHostedBrowser({
    policy: () => ({ enabled: true, monthlyBrowserHours: 1, maxRunningBrowsers: 1, sessionsPerMinute: 2 }),
    access: () => { throw new Error('Unexpected live browser'); },
  });
}
