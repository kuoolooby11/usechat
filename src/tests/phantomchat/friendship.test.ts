import {describe, expect, it} from 'vitest';
import {finalizeEvent, generateSecretKey, getPublicKey} from 'nostr-tools/pure';
import {parseFriendshipProof, projectFriendships} from '../../lib/phantomchat/friendship';

describe('signed friendship proofs', () => {
  const aliceKey = generateSecretKey();
  const bobKey = generateSecretKey();
  const alice = getPublicKey(aliceKey);
  const bob = getPublicKey(bobKey);
  const now = Math.floor(Date.now() / 1000);
  const sign = (key: Uint8Array, recipient: string, action: string, request?: string) =>
    finalizeEvent({kind: 24190, created_at: now, tags: [['p', recipient]],
      content: JSON.stringify({action, request, nickname: '测试账号', note: '你好'})}, key);
  const request = sign(aliceKey, bob, 'request');
  const proof = (event: unknown) => parseFriendshipProof(JSON.stringify(event))!;

  it('projects an acceptance to both identities with either delivery order', () => {
    const accepted = proof(sign(bobKey, alice, 'accept', request.id));
    for(const identity of [alice, bob]) {
      expect(projectFriendships(identity, [accepted, proof(request)])[0].state).toBe('accepted');
    }
  });

  it('rejects modified signatures and ignores otherwise valid replies from the wrong identity or to the wrong recipient', () => {
    const other = generateSecretKey();
    expect(proof({...request, tags: [['p', getPublicKey(other)]]})).toBeUndefined();
    expect(projectFriendships(alice, [
      proof(request),
      proof(sign(other, alice, 'accept', request.id)),
      proof(sign(bobKey, getPublicKey(other), 'accept', request.id))
    ])[0].state).toBe('pending');
  });

  it('does not accept a declined or withdrawn request when an old decision is delivered again', () => {
    const accepted = proof(sign(bobKey, alice, 'accept', request.id));
    const declined = proof(sign(bobKey, alice, 'decline', request.id));
    const withdrawn = proof(sign(aliceKey, bob, 'withdraw', request.id));
    expect(projectFriendships(alice, [proof(request), declined, accepted])[0].state).toBe('declined');
    expect(projectFriendships(bob, [withdrawn, accepted, proof(request)])[0].state).toBe('withdrawn');
    expect(projectFriendships(bob, [proof(request)], now + 8 * 86400)[0].state).toBe('expired');
  });
});
