import Button from '@components/button';
import Icon from '@components/icon';
import {FOLDER_ID_ALL} from '@appManagers/constants';
import InputField from '@components/inputField';
import {decodePubkey, npubEncode} from '@lib/phantomchat/nostr-identity';
import {getMapping} from '@lib/phantomchat/virtual-peers-db';
import type {initFriendships} from '@lib/phantomchat/friendship';
import './friendship-ui.css';

type Service = ReturnType<typeof initFriendships>;
const statuses = {pending: '等待对方同意', accepted: '已成为好友', declined: '已拒绝', withdrawn: '已撤回', expired: '已过期'};

export function mountFriendshipEntry(service: Service) {
  if(document.querySelector('.usechat-friend-dialog')) return;

  const makeEntry = (style: string) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `usechat-friend-entry ${style}`;
    button.setAttribute('aria-haspopup', 'dialog');
    const caption = document.createElement('span');
    caption.textContent = '好友申请';
    const badge = document.createElement('span');
    badge.className = 'usechat-friend-count';
    badge.setAttribute('aria-hidden', 'true');
    button.append(Icon('group_filled', 'usechat-friend-icon'), caption, badge);
    return {button, badge};
  };

  const rail = makeEntry('folders-sidebar__folder-item usechat-friend-rail');
  const strip = makeEntry('chatlist-folder-badge usechat-friend-strip');
  // Keep this action outside the indexed folder targets used by horizontalMenu.
  // CSS places it after Chats without shifting the selected folder indices.
  strip.button.dataset.tab = '-1';
  const railContainer = document.getElementById('folders-sidebar');
  const folderTabs = document.getElementById('folders-tabs');
  const placeEntries = () => {
    const chats = railContainer?.querySelector(`[data-filter-id="${FOLDER_ID_ALL}"]`);
    if(chats && chats.nextElementSibling !== rail.button) chats.after(rail.button);
    if(folderTabs && folderTabs.lastElementChild !== strip.button) folderTabs.append(strip.button);
  };
  // The rail is created and disposed when the folder layout preference changes.
  const layout = new MutationObserver(placeEntries);
  if(railContainer) layout.observe(railContainer, {childList: true, subtree: true});
  if(folderTabs) layout.observe(folderTabs, {childList: true});
  placeEntries();

  const dialog = document.createElement('dialog');
  dialog.className = 'usechat-friend-dialog';
  dialog.lang = 'zh-CN';
  const title = document.createElement('h2');
  title.id = 'usechat-friend-title';
  title.textContent = '好友申请';
  dialog.setAttribute('aria-labelledby', title.id);
  const add = new InputField({labelText: '个人 ID（npub）', plainText: true});
  const note = new InputField({labelText: '验证留言（可选）', plainText: true, maxLength: 240});
  add.container.setAttribute('data-testid', 'friend-search');
  note.container.setAttribute('data-testid', 'friend-note');
  const form = document.createElement('form');
  const send = Button('btn-primary btn-color-primary');
  send.type = 'submit';
  send.textContent = '发送好友申请';
  form.append(add.container, note.container, send);
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  const list = document.createElement('div');
  const close = Button('btn-primary btn-transparent');
  close.textContent = '关闭';
  close.addEventListener('click', () => dialog.close());
  const header = document.createElement('header');
  header.append(title, close);
  dialog.append(header, form, status, list);
  document.body.append(dialog);

  const action = (text: string, onClick: () => Promise<void>) => {
    const btn = Button('btn-primary btn-transparent');
    btn.textContent = text;
    btn.addEventListener('click', async() => {
      btn.disabled = true;
      try {
        await onClick();
      } catch{
        status.textContent = '操作失败，请重试。';
      } finally {
        btn.disabled = false;
      }
    });
    return btn;
  };
  const render = () => {
    const entries = service.snapshot();
    const unread = entries.filter(entry => entry.direction === 'incoming' && entry.state === 'pending').length;
    for(const {button, badge} of [rail, strip]) {
      badge.hidden = unread === 0;
      badge.textContent = String(unread);
      button.setAttribute('aria-label', unread ? `好友申请，${unread} 条待处理` : '好友申请');
    }
    if(!dialog.open) return;
    list.replaceChildren();
    if(service.upgradeBlocked) {
      status.dataset.storageUpgrade = '';
      status.textContent = '本地数据升级被旧标签页或后台任务阻塞。请关闭其他 UseChat 标签页，然后重试。';
      list.append(action('重试数据升级', async() => {
        await service.retryStorage();
        if(!service.upgradeBlocked) status.textContent = '';
      }));
      return;
    }
    if('storageUpgrade' in status.dataset) {
      delete status.dataset.storageUpgrade;
      status.textContent = '';
    }
    const friends = document.createElement('h3');
    friends.textContent = '好友列表';
    list.append(friends);
    if(!entries.some(entry => entry.state !== 'accepted')) {
      const empty = document.createElement('p');
      empty.textContent = '暂无好友申请。';
      list.append(empty);
    }
    const shown = new Set<string>();
    for(const entry of entries.filter(entry => entry.state === 'accepted')) {
      if(shown.has(entry.peer)) continue;
      shown.add(entry.peer);
      const label = entry.nickname || npubEncode(entry.peer);
      list.append(action(label, async() => {
        const mapping = await getMapping(entry.peer);
        if(!mapping) {
          status.textContent = '正在同步好友，请稍后重试。';
          return;
        }
        const {default: im} = await import('@lib/appImManager');
        dialog.close();
        await im.setPeer({peerId: mapping.peerId.toPeerId(false)});
      }));
    }
    const requests = document.createElement('h3');
    requests.textContent = '申请记录';
    list.append(requests);
    for(const entry of entries.filter(entry => entry.state !== 'accepted').reverse()) {
      const row = document.createElement('article');
      row.dataset.testid = 'friend-request';
      const name = document.createElement('strong');
      name.textContent = entry.nickname || (entry.direction === 'incoming' ? '好友申请' : '已发送申请');
      const id = document.createElement('p');
      id.textContent = npubEncode(entry.peer);
      const detail = document.createElement('p');
      detail.textContent = entry.note;
      const state = document.createElement('p');
      state.textContent = entry.direction === 'incoming' && entry.state === 'pending' ? '待处理' : statuses[entry.state];
      row.append(name, id, detail, state);
      if(entry.state === 'pending') {
        if(entry.direction === 'incoming') row.append(
          action('同意', () => service.decide(entry.request, 'accept')),
          action('拒绝', () => service.decide(entry.request, 'decline'))
        );
        else row.append(action('撤回', () => service.decide(entry.request, 'withdraw')));
      }
      list.append(row);
    }
  };

  form.addEventListener('submit', async event => {
    event.preventDefault();
    const value = add.value.trim().toLowerCase();
    let pubkey: string;
    try {
      if(!value.startsWith('npub1')) throw new Error('expected npub');
      pubkey = decodePubkey(value);
      if(!/^[a-f0-9]{64}$/.test(pubkey)) throw new Error('invalid npub');
    } catch{
      status.textContent = '请输入有效的个人 ID。';
      return;
    }
    if(pubkey === service.own) {
      status.textContent = '不能向自己发送好友申请。';
      return;
    }
    send.disabled = true;
    try {
      await service.sendRequest(pubkey, note.value);
      status.textContent = service.hasAccepted(pubkey) ? '你们已经是好友。' : '申请已保存，等待对方同意。';
      add.value = note.value = '';
    } catch{
      status.textContent = '无法保存好友申请，请重试。';
    } finally {
      send.disabled = false;
    }
  });
  service.addEventListener('change', render);
  for(const {button} of [rail, strip]) {
    button.addEventListener('click', () => {
      dialog.showModal();
      render();
    });
  }
  render();
}
