import confirmationPopup from '@components/confirmationPopup';
import {toast} from '@components/toast';

export default async function showLogOutPopup() {
  try {
    await confirmationPopup({
      title: '退出登录',
      descriptionRaw: '此浏览器的所有标签页都将退出，聊天记录会保留。请确认你已备份登录密钥。',
      button: {text: document.createTextNode('退出登录'), isDanger: true}
    });
  } catch {
    return;
  }

  try {
    const {signOutIdentity} = await import('@lib/phantomchat/identity-session');
    await signOutIdentity();
  } catch {
    toast('退出失败，请重试。');
  }
}
