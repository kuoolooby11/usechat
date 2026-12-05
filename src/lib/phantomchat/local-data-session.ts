import {openLocalDataVault} from './local-data-keys';
import type {LocalDataVault} from './local-data-vault';

type Session = {owner: string; vault: Promise<LocalDataVault>};
let current: Session | undefined;

function close() {
  const session = current;
  current = undefined;
  void session?.vault.then(vault => vault.lock()).catch(() => {});
}

export function startLocalDataSession(owner: string, identitySecret: Uint8Array) {
  close();
  const vault = openLocalDataVault(owner, identitySecret).finally(() => identitySecret.fill(0));
  void vault.catch(() => {});
  current = {owner, vault};
  return vault;
}

export function getLocalDataSession() {
  return current;
}

if(typeof window !== 'undefined') {
  window.addEventListener('pagehide', close);
  window.addEventListener('phantomchat:session-locked', close);
}
