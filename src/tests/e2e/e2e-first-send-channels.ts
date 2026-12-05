/** Run after pnpm build. Uses real Chromium and two retaining Nostr relays. */
import assert from 'node:assert/strict';
import {once} from 'node:events';
import express from 'express';
import {chromium, expect, type BrowserContext, type Page} from '@playwright/test';
import {startRetainingRelay} from './helpers/retaining-relay';

async function addContact(page: Page, npub: string, nickname: string) {
  await page.locator('.sidebar-tools-button:visible').first().click();
  await page.locator('.btn-menu-item:visible').filter({hasText: 'Add to contacts'}).first().click();
  const stableInput = page.getByPlaceholder('npub1...', {exact: true});
  await expect(stableInput.or(page.getByTestId('add-contact-kind-human')).first()).toBeVisible();
  if(await stableInput.isVisible()) {
    await stableInput.fill(npub);
    await page.getByPlaceholder('Nickname (optional)').fill(nickname);
    await page.getByRole('button', {name: 'Add', exact: true}).click();
    await expect(stableInput).toBeHidden();
    return;
  }
  await page.getByTestId('add-contact-kind-human').click();
  await page.getByTestId('add-contact-npub').fill(npub);
  await page.getByTestId('add-contact-name').fill(nickname);
  await page.getByTestId('add-contact-submit').click();
  await expect(page.locator('.add-contact-container')).toBeHidden({timeout: 30000});
}

async function send(page: Page, text: string) {
  const composer = page.locator('.chat-input [contenteditable="true"]:visible').first();
  await composer.fill(text);
  await page.locator('.chat-input button.btn-send:visible').first().click();
}

async function verify(page: Page, count: number) {
  const bubbles = page.locator('.bubbles .bubble[data-mid]:visible').filter({hasText: 'Same test content'});
  await expect(bubbles).toHaveCount(count, {timeout: 45000});
  const mids = await bubbles.evaluateAll(elements => elements.map(el => el.getAttribute('data-mid')));
  assert.equal(new Set(mids).size, count);
}

async function main() {
  const relays = await Promise.all([startRetainingRelay(), startRetainingRelay()]);
  const app = express();
  app.use(express.static(process.env.CHANNEL_SMOKE_DIST || 'dist'));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const browser = await chromium.launch({executablePath: process.env.CHROMIUM_PATH});
  try {
    for(const path of ['/?channel=stable', '/preview/index.html?channel=preview']) {
      const contexts = await Promise.all([browser.newContext(), browser.newContext()]);
      const register = async(context: BrowserContext, label: string) => {
        await context.addInitScript(urls => {
          Reflect.set(window, '__phantomchatTestRelays', urls.map(url => ({url, read: true, write: true})));
        }, relays.map(relay => relay.url));
        await context.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
        const page = await context.newPage();
        await page.goto(origin + path);
        await page.getByRole('button', {name: '创建账号', exact: true}).click();
        const npub = await page.getByLabel('个人 ID（npub）').inputValue();
        await page.getByLabel('昵称（可选）').fill(label);
        await page.getByLabel('我已妥善备份登录密钥').check();
        await page.getByRole('button', {name: '进入聊天'}).click();
        await page.waitForFunction(() => !!window.__phantomchatChatAPI && !!Reflect.get(window, 'appImManager')?.chat);
        return {page, npub};
      };
      try {
        const [a, b] = await Promise.all(contexts.map((context, i) => register(context, i ? 'Bob' : 'Alice')));
        await Promise.all([addContact(a.page, b.npub, 'Bob'), addContact(b.page, a.npub, 'Alice')]);
        for(const [sender, count] of [[a.page, 1], [b.page, 2], [a.page, 3], [a.page, 4]] as const) {
          await send(sender, 'Same test content');
          await Promise.all([verify(a.page, count), verify(b.page, count)]);
        }
        relays.forEach(relay => relay.reconnect());
        await Promise.all([a.page.reload(), b.page.reload()]);
        for(const page of [a.page, b.page]) {
          await page.locator('.chatlist-chat:visible').first().click();
          await verify(page, 4);
        }
        console.log('PASS first sends, equal payloads and relay replay', path);
      } finally {
        await Promise.all(contexts.map(context => context.close()));
      }
    }
  } finally {
    await browser.close();
    await Promise.all(relays.map(relay => relay.close()));
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
