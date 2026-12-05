import {finalizeEvent, verifyEvent} from 'nostr-tools/pure';
import {createGiftWrap, createRumor, createSeal, type NTNostrEvent} from './nostr-crypto';
import {getContactPrefs, setContactPrefs} from './contact-prefs';
import {getDeletedPeer, getMapping} from './virtual-peers-db';
import {openLocalDataVault} from './local-data-keys';
import type {LocalDataEnvelope, LocalDataVault} from './local-data-vault';
import {openVersionedLocalStore, replaceMigratedRecord, sealMigrationRecord, StorageUpgradeBlocked} from './local-data-migration';
import {isLocalPhantom} from './sender-gate';
import {getMessageRequestStore} from './message-requests';
import type {DecryptedMessage} from './nostr-relay';

const CONTROL = 'usechat-friend-v1';
const KIND = 24190;
const RETRY_MS = 120000;
const WINDOW_SEC = 7 * 86400;
const keyPattern = /^[0-9a-f]{64}$/;
type Action = 'request' | 'accept' | 'decline' | 'withdraw';
type Friendship = {action: Action; request?: string; nickname: string; note?: string};
type Proof = {event: NTNostrEvent; body: Friendship; to: string};
type Transport = {
  getPrivateKey(): Uint8Array | null;
  isConnected(): boolean;
  publishRawEvent(event: NTNostrEvent): Promise<unknown>;
};
export type FriendEntry = {request: string; peer: string; direction: 'incoming' | 'outgoing';
  state: 'pending' | 'accepted' | 'declined' | 'withdrawn' | 'expired'; nickname: string; note: string};

export function parseFriendshipProof(value: string): Proof | undefined {
  if(value.length > 4000) return;
  try {
    const event: NTNostrEvent = JSON.parse(value);
    if(event.kind !== KIND || !Number.isInteger(event.created_at) || event.created_at > Date.now() / 1000 + 300 ||
      !verifyEvent(event)) return;
    const recipients = event.tags.filter(tag => tag[0] === 'p');
    const to = recipients[0]?.[1];
    if(recipients.length !== 1 || !keyPattern.test(to) || to === event.pubkey) return;
    const body: Friendship = JSON.parse(event.content);
    if(!['request', 'accept', 'decline', 'withdraw'].includes(body.action) ||
      typeof body.nickname !== 'string' || body.nickname.length > 80 ||
      (body.note !== undefined && (typeof body.note !== 'string' || body.note.length > 240)) ||
      (body.action !== 'request' && !keyPattern.test(body.request ?? ''))) return;
    return {event, body, to};
  } catch{}
}

/** Pure projection. A delayed decision can arrive before the request. */
export function projectFriendships(own: string, proofs: Proof[], now = Date.now() / 1000): FriendEntry[] {
  const decisions = new Map<string, Proof[]>();
  for(const proof of proofs) {
    if(proof.body.request) {
      const previous = decisions.get(proof.body.request) ?? [];
      previous.push(proof);
      decisions.set(proof.body.request, previous);
    }
  }
  return proofs.filter(({event, body, to}) => body.action === 'request' && (event.pubkey === own || to === own))
  .map(({event, body, to}) => {
    const outgoing = event.pubkey === own;
    const replies = (decisions.get(event.id) ?? []).filter(reply =>
      reply.event.created_at >= event.created_at && reply.event.created_at <= event.created_at + WINDOW_SEC &&
      (reply.body.action === 'withdraw' ? reply.event.pubkey === event.pubkey && reply.to === to :
        reply.event.pubkey === to && reply.to === event.pubkey));
    const withdraw = replies.some(reply => reply.body.action === 'withdraw');
    const decline = replies.some(reply => reply.body.action === 'decline');
    const accepted = replies.find(reply => reply.body.action === 'accept');
    const state = withdraw ? 'withdrawn' : decline ? 'declined' : accepted ? 'accepted' :
      now > event.created_at + WINDOW_SEC ? 'expired' : 'pending';
    return {request: event.id, peer: outgoing ? to : event.pubkey, direction: outgoing ? 'outgoing' : 'incoming',
      state, nickname: outgoing ? accepted?.body.nickname ?? '' : body.nickname, note: body.note ?? ''};
  });
}

function openStore() {
  return openVersionedLocalStore('usechat-friendships', 2, db => {
    if(db.objectStoreNames.contains('proofs')) return;
    const store = db.createObjectStore('proofs', {keyPath: ['own', 'id']});
    store.createIndex('own', 'own');
  });
}

interface StoredProof {own: string; id: string; json: string; queued?: boolean; lastAttempt?: number}
type DiskProof = StoredProof & {sealed?: LocalDataEnvelope};
const proofNamespace = 'usechat-friendships/proofs';

class Friendships extends EventTarget {
  private closed = false;
  upgradeBlocked = false;
  private readonly vault: Promise<LocalDataVault>;
  private readonly interval: ReturnType<typeof setInterval>;
  private proofs = new Map<string, Proof>();
  private queued = new Map<string, StoredProof>();
  private entries: FriendEntry[] = [];
  private friends = new Set<string>();
  private projected = new Set<string>();
  private serial = Promise.resolve();
  private publishing = false;
  private readonly changes = typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel('usechat-friendships');
  private materialize = new Map<string, Promise<void>>();
  private held = new Map<string, {msg: DecryptedMessage; expires: number; replay: (msg: DecryptedMessage) => unknown}>();

  constructor(readonly own: string, private pool: Transport, private nickname: string, identitySecret: Uint8Array) {
    super();
    this.vault = openLocalDataVault(own, identitySecret).finally(() => identitySecret.fill(0));
    window.addEventListener('pagehide', () => this.close(), {once: true});
    window.addEventListener('phantomchat:session-locked', () => this.close(), {once: true});
    this.changes?.addEventListener('message', event => {
      if(event.data === this.own) void this.schedule(() => this.refreshFromDisk()).catch(() => {});
    });
    const load = this.refreshFromDisk();
    this.serial = load.catch(() => {});
    void load.then(() => this.flush()).catch(() => {});
    this.interval = setInterval(() => { void this.flush().catch(() => {}); }, RETRY_MS);
  }

  close() {
    this.closed = true;
    clearInterval(this.interval);
    this.changes?.close();
    void this.vault.then(vault => vault.lock()).catch(() => {});
    this.entries = [];
    this.friends.clear();
    this.proofs.clear();
    this.queued.clear();
    this.held.clear();
    this.dispatchEvent(new Event('change'));
  }

  private async refreshFromDisk() {
    const vault = await this.vault;
    if(this.closed) return;
    const db = await openStore().catch(error => {
      if(error instanceof StorageUpgradeBlocked) {
        this.upgradeBlocked = true;
        this.dispatchEvent(new Event('change'));
      }
      throw error;
    });
    this.upgradeBlocked = false;
    try {
      const rows = await new Promise<DiskProof[]>((resolve, reject) => {
        const request = db.transaction('proofs').objectStore('proofs').index('own').getAll(this.own);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      for(const row of rows) {
        const json = row.sealed ? await vault.decrypt(proofNamespace, row.id, row.sealed) : row.json;
        if(this.closed) return;
        const proof = parseFriendshipProof(json);
        if(!proof || proof.event.id !== row.id || (proof.event.pubkey !== this.own && proof.to !== this.own)) continue;
        if(!row.sealed) {
          const sealed = await sealMigrationRecord(vault, proofNamespace, row.id, json);
          const equalBytes = (left: Uint8Array, right: Uint8Array) => left.length === right.length &&
            left.every((value, index) => value === right[index]);
          await replaceMigratedRecord<DiskProof>(db, 'proofs', [row.own, row.id], current => {
            if(this.closed || !current || current.sealed || current.json !== json) return;
            return {...current, json: '', sealed};
          }, candidate => candidate.json === '' && candidate.sealed?.version === sealed.version &&
            equalBytes(candidate.sealed.iv, sealed.iv) &&
            equalBytes(new Uint8Array(candidate.sealed.ciphertext), new Uint8Array(sealed.ciphertext)));
        }
        if(this.closed) return;
        this.proofs.set(row.id, proof);
        if(row.queued) this.queued.set(row.id, {...row, json});
      }
      if(!this.closed) this.updateView();
    } finally {
      db.close();
    }
  }

  retryStorage() {
    return this.schedule(() => this.refreshFromDisk());
  }

  private async put(row: StoredProof, onlyNew = false) {
    const vault = await this.vault;
    const sealed = await vault.encrypt(proofNamespace, row.id, row.json);
    const db = await openStore();
    try {
      await this.writeProof(db, {...row, json: '', sealed}, onlyNew);
    } finally {
      db.close();
    }
  }

  private writeProof(db: IDBDatabase, row: DiskProof, onlyNew: boolean) {
    if(this.closed) return Promise.reject(new Error('Friendship session is closed'));
    return new Promise<void>((resolve, reject) => {
      const tx = db.transaction('proofs', 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      const store = tx.objectStore('proofs');
      if(onlyNew) {
        const read = store.get([row.own, row.id]);
        read.onsuccess = () => {
          const previous = read.result as DiskProof | undefined;
          if(this.closed) { tx.abort(); return; }
          if(!previous) store.put(row);
        };
      } else {
        store.put(row);
      }
    });
  }

  private updateView() {
    this.entries = projectFriendships(this.own, [...this.proofs.values()]);
    this.friends = new Set(this.entries.filter(entry => entry.state === 'accepted').map(entry => entry.peer));
    for(const [id, entry] of this.held) {
      if(entry.expires <= Date.now()) this.held.delete(id);
      else if(this.friends.has(entry.msg.from)) {
        this.held.delete(id);
        queueMicrotask(() => { void Promise.resolve().then(() => entry.replay(entry.msg)).catch(() => {}); });
      }
    }
    for(const entry of this.entries) {
      if(entry.state !== 'accepted' || this.projected.has(entry.peer) || this.materialize.has(entry.peer)) continue;
      const projection = this.addFriend(entry).then(() => {
        this.projected.add(entry.peer);
        this.dispatchEvent(new Event('change'));
      }).catch(() => {}).finally(() => this.materialize.delete(entry.peer));
      this.materialize.set(entry.peer, projection);
    }
    this.dispatchEvent(new Event('change'));
  }

  private async addFriend(entry: FriendEntry) {
    const blocked = await getMessageRequestStore().isBlocked(entry.peer);
    if(blocked) return;
    if(await getDeletedPeer(entry.peer) || await getMapping(entry.peer)) return;
    await setContactPrefs(entry.peer, {kind: 'human'});
    const {addP2PContact} = await import('./add-p2p-contact');
    await addP2PContact({pubkey: entry.peer, nickname: entry.nickname, source: 'friendship', connect: false});
  }

  snapshot(): FriendEntry[] {
    const seen = new Set<string>();
    return this.entries.filter(entry => {
      if(entry.state !== 'pending') return true;
      const key = entry.direction + ':' + entry.peer;
      if(seen.has(key) || this.friends.has(entry.peer)) return false;
      seen.add(key);
      return true;
    });
  }

  async canMessage(peer: string): Promise<boolean> {
    if(peer === this.own) return true;
    await this.serial;
    if(await getMessageRequestStore().isBlocked(peer) || await getDeletedPeer(peer)) return false;
    if(this.friends.has(peer)) return true;
    const prefs = await getContactPrefs(peer);
    return isLocalPhantom(peer) || prefs?.kind === 'phantom' || prefs?.kind === 'provider';
  }

  hasAccepted(peer: string): boolean {
    return this.friends.has(peer);
  }

  holdIncoming(msg: DecryptedMessage, replay?: (msg: DecryptedMessage) => unknown): boolean {
    if(!replay || this.held.size >= 50 || !this.entries.some(entry =>
      entry.peer === msg.from && entry.direction === 'outgoing' && entry.state === 'pending')) return false;
    this.held.set(msg.id, {msg, replay, expires: Date.now() + 60000});
    return true;
  }

  private schedule(fn: () => Promise<void>) {
    const result = this.serial.then(() => { if(!this.closed) return fn(); });
    this.serial = result.catch(() => {});
    return result;
  }

  sendRequest(to: string, note: string) {
    return this.schedule(async() => {
      await this.refreshFromDisk();
      if(!keyPattern.test(to) || to === this.own) throw new Error('不能向自己发送好友申请。');
      if(this.friends.has(to) || this.entries.some(entry => entry.peer === to &&
        entry.direction === 'outgoing' && entry.state === 'pending')) return;
      await this.sign(to, {action: 'request', nickname: this.nickname, note: note.trim().slice(0, 240)});
    });
  }

  decide(id: string, action: Exclude<Action, 'request'>) {
    return this.schedule(async() => {
      await this.refreshFromDisk();
      const request = this.entries.find(entry => entry.request === id);
      if(request?.state !== 'pending' || request.direction !== (action === 'withdraw' ? 'outgoing' : 'incoming')) return;
      await this.sign(request.peer, {action, request: id, nickname: this.nickname});
    });
  }

  private async sign(to: string, body: Friendship) {
    const key = this.pool.getPrivateKey();
    if(!key) throw new Error('身份尚未解锁。');
    const event = finalizeEvent({kind: KIND, created_at: Math.floor(Date.now() / 1000),
      tags: [['p', to], ['nonce', crypto.randomUUID()]], content: JSON.stringify(body)}, key) as NTNostrEvent;
    const json = JSON.stringify(event);
    const row = {own: this.own, id: event.id, json, queued: true};
    await this.put(row);
    this.proofs.set(event.id, {event, body, to});
    this.queued.set(event.id, row);
    this.updateView();
    this.changes?.postMessage(this.own);
    void this.flush().catch(() => {});
  }

  receive(from: string, json: string) {
    return this.schedule(async() => {
      const proof = parseFriendshipProof(json);
      if(!proof || proof.event.pubkey !== from || (proof.to !== this.own && from !== this.own) ||
        this.proofs.has(proof.event.id)) return;
      // Existing deleted/blocked peers cannot reopen the conversation through a request.
      if(from !== this.own && await getMessageRequestStore().isBlocked(from)) return;
      if(Date.now() / 1000 - proof.event.created_at > WINDOW_SEC) return;
      await this.put({own: this.own, id: proof.event.id, json}, true);
      this.proofs.set(proof.event.id, proof);
      this.updateView();
      this.changes?.postMessage(this.own);
    });
  }

  async flush() {
    if(this.closed || this.publishing || !this.pool.isConnected()) return;
    const key = this.pool.getPrivateKey();
    if(!key) return;
    this.publishing = true;
    try {
      await this.refreshFromDisk();
      const now = Date.now();
      for(const row of this.queued.values()) {
        if(this.closed) return;
        const proof = this.proofs.get(row.id);
        if(!proof || now / 1000 - proof.event.created_at > WINDOW_SEC ||
          now - (row.lastAttempt ?? 0) < RETRY_MS) continue;
        if(proof.body.action === 'request' && this.entries.some(entry =>
          entry.request === row.id && entry.state !== 'pending')) continue;
        const tags = [['control', 'true'], ['usechat', CONTROL], ['p', proof.to]];
        const wire = createRumor(row.json, key, tags);
        await Promise.all([proof.to, this.own].map(async to => {
          const wrap = createGiftWrap(createSeal(wire, key, to), to);
          await this.pool.publishRawEvent(wrap);
        }));
        row.lastAttempt = now;
        await this.put(row);
      }
    } finally {
      this.publishing = false;
    }
  }
}

let service: Friendships | undefined;
export const getFriendships = () => service;
export function initFriendships(own: string, pool: Transport, privateKeyHex: string, nickname?: string) {
  const secret = Uint8Array.from(privateKeyHex.match(/.{2}/g) ?? [], pair => parseInt(pair, 16));
  service?.close();
  service = new Friendships(own, pool, (nickname ?? '').slice(0, 80), secret);
  return service;
}
export function isFriendshipControl(tags?: string[][]): boolean {
  return !!tags?.some(tag => tag[0] === 'usechat' && tag[1] === CONTROL);
}
