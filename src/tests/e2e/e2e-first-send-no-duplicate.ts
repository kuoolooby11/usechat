// @ts-nocheck
/**
 * First message to a brand-new contact must paint ONE own bubble.
 *
 * Repro of the duplicate own bubble: with the peer's chat open (as a bot's is),
 * the sender's empty chat keeps re-running its history load, which pulled the
 * Worker's temp copy of the in-flight send back out and drew it next to the
 * bubble VMT had already painted. `message_sent` then renamed the temp bubble
 * onto the same mid, leaving two. Later sends were fine; leaving and re-entering
 * the chat showed one. Also hold publish completion until the sender has
 * consumed the actual relay echo: it must reuse the optimistic message's mid.
 *
 * Run against Vite with FUZZ_APP_URL; disposable identities and an isolated relay.
 */
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {useIsolatedNetwork} from './helpers/isolated-network';
import {LocalRelay} from './helpers/local-relay';
import {launchOptions} from './helpers/launch-options';
import {createUser, linkContacts, sendTextViaUI} from '../fuzz/harness';

useIsolatedNetwork();

const bubblesWith = (page, text) => page.evaluate((text) => {
  return Array.from(document.querySelectorAll('.bubbles .bubble'))
  .filter((b) => (b.textContent || '').includes(text))
  .map((b) => b.dataset.mid);
}, text);

async function main() {
  const relay = new LocalRelay();
  await relay.start();
  const browser = await chromium.launch(launchOptions);
  try {
    const [A, B] = await Promise.all([
      createUser(browser, 'userA', 'Alice-First', relay, {}),
      createUser(browser, 'userB', 'Bob-First', relay, {})
    ]);
    await Promise.all([A, B].map(({page}) =>
      page.waitForFunction(() => !!window.appImManager?.setPeer, undefined, {timeout: 60000})
    ));
    await linkContacts(A, B);

    // The peer has the chat open and replies straight away, like a bot.
    await B.page.evaluate((peerId) => window.appImManager.setPeer({peerId}), B.remotePeerId);
    await B.page.bringToFront();
    await A.page.evaluate((peerId) => window.appImManager.setPeer({peerId}), A.remotePeerId);
    await A.page.waitForTimeout(1500);

    // A cold first send to a new peer waits on relay dials and ACKs; hold the
    // sender's publish for a moment so the race window is as wide as it is on a
    // real network instead of a few ms on the in-process relay.
    const first = `first-${Date.now()}`;
    await A.page.evaluate(({first, ownPubkey}) => {
      const pool = window.__phantomchatChatAPI.relayPool;
      const publish = pool.publish.bind(pool);
      pool.addOnMessageListener((msg) => {
        if(msg.from === ownPubkey && msg.content === first) {
          window.__firstSendEchoId = msg.id;
        }
      });
      pool.publish = async(...args) => {
        if(args[1] !== first) return publish(...args);
        await new Promise((resolve) => setTimeout(resolve, 1500));
        const result = await publish(...args);
        await new Promise((resolve) => { window.__finishFirstSend = resolve; });
        return result;
      };
    }, {first, ownPubkey: A.pubkeyHex});

    await sendTextViaUI(A, first);
    const firstBubble = A.page.locator('.bubbles .bubble[data-mid]').filter({hasText: first}).first();
    await firstBubble.waitFor({timeout: 10000});
    const firstMid = await firstBubble.getAttribute('data-mid');
    for(const ms of [300, 1000]) {
      await A.page.waitForTimeout(ms);
      const mids = await bubblesWith(A.page, first);
      assert.equal(mids.length, 1, `first send in flight: expected 1 own bubble after +${ms}ms, got ${mids.length} (${mids.join(', ')})`);
    }

    await B.page.locator('.bubbles .bubble').filter({hasText: first}).first().waitFor({timeout: 15000});
    await A.page.waitForFunction(() => window.__firstSendEchoId && window.__finishFirstSend, undefined, {timeout: 30000});
    const echoId = await A.page.evaluate(() => window.__firstSendEchoId);
    try {
      const ownMids = await bubblesWith(A.page, first);
      const rows = await A.page.evaluate(async({first, ownPubkey, peerPubkey}) => {
        const {getMessageStore} = await import('/src/lib/phantomchat/message-store.ts');
        const store = getMessageStore();
        const history = await store.getMessages(store.getConversationId(ownPubkey, peerPubkey));
        return history.filter((row) => row.content === first).map(({eventId, mid}) => ({eventId, mid: String(mid)}));
      }, {first, ownPubkey: A.pubkeyHex, peerPubkey: B.pubkeyHex});
      assert.deepEqual(rows, [{eventId: echoId, mid: firstMid}], `relay self-echo must preserve the single optimistic row and mid (rendered: ${ownMids.join(', ')})`);
      assert.deepEqual(ownMids, [firstMid], 'sender must show one bubble after the self-echo');
      assert.equal((await bubblesWith(B.page, first)).length, 1, 'recipient must show one first message');
    } finally {
      await A.page.evaluate(() => window.__finishFirstSend());
    }
    // Open the conversation again after delivery so the peer-open read batch
    // actually sees the first message in history.
    await B.page.evaluate(() => window.appImManager.setPeer());
    await sendTextViaUI(B, 'pong from peer');
    await A.page.locator('.bubbles .bubble').filter({hasText: 'pong from peer'}).first().waitFor({timeout: 15000});
    await A.page.waitForFunction((id) =>
      window.__phantomchatChatAPI.getDeliveryTracker()?.getState(id)?.state === 'read',
    echoId, {timeout: 15000});

    for(const ms of [300, 1500, 4000]) {
      await A.page.waitForTimeout(ms);
      const mids = await bubblesWith(A.page, first);
      assert.equal(mids.length, 1, `first send: expected 1 own bubble after +${ms}ms, got ${mids.length} (${mids.join(', ')})`);
    }

    const second = `second-${Date.now()}`;
    await sendTextViaUI(A, second);
    await B.page.locator('.bubbles .bubble').filter({hasText: second}).first().waitFor({timeout: 15000});
    assert.equal((await bubblesWith(A.page, second)).length, 1, 'second send: expected 1 own bubble');
    assert.equal((await bubblesWith(B.page, second)).length, 1, 'second send: expected 1 recipient bubble');
    console.log('PASS e2e-first-send-no-duplicate');
  } finally {
    await browser.close();
    await relay.stop();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
