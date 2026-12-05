import {clearConversationKeyCache} from './nostr-crypto';
import type {NostrIdentity} from './nostr-identity';
import {forgetIdentitySession, type EncryptedIdentityRecord} from './key-storage';

export type IdentitySessionProfile = Pick<EncryptedIdentityRecord, 'npub' | 'displayName' | 'protectionType'>;
const SIGN_OUT = 'phantomchat:sign-out';
let temporaryIdentity: NostrIdentity | undefined;
let currentNpub: string | undefined;
let authCancelled = false;
const channel = typeof window !== 'undefined' && typeof BroadcastChannel === 'function' ?
  new BroadcastChannel(SIGN_OUT) : undefined;

function endLocalSession() {
  if(authCancelled) return;
  authCancelled = true;
  temporaryIdentity = undefined;
  currentNpub = undefined;
  clearConversationKeyCache();
  window.dispatchEvent(new Event('phantomchat:session-locked'));
  try {
    window.__phantomchatChatAPI?.disconnect();
  } finally {
    location.reload();
  }
}

if(typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if(event.key === SIGN_OUT && event.newValue) endLocalSession();
  });
  if(channel) channel.onmessage = () => endLocalSession();
  window.addEventListener('pagehide', () => { temporaryIdentity = undefined; });
  window.addEventListener('pageshow', (event) => {
    if(event.persisted && currentNpub) endLocalSession();
  });
}

export function startLocalSession(identity: NostrIdentity, temporary: boolean): boolean {
  if(authCancelled) return false;
  currentNpub = identity.npub;
  temporaryIdentity = temporary ? identity : undefined;
  return true;
}

export function getTemporaryIdentity(): NostrIdentity | undefined {
  return temporaryIdentity;
}

export async function signOutIdentity(): Promise<void> {
  if(!currentNpub) throw new Error('No active identity');
  await forgetIdentitySession(currentNpub);
  try {
    localStorage.removeItem('phantomchat_identity');
    localStorage.setItem(SIGN_OUT, crypto.randomUUID());
  } catch{}
  channel?.postMessage('sign-out');
  endLocalSession();
}
