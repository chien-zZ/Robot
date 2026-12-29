import { logoutSession } from './auth.js';
import { changePassword, fetchProfile, updateProfile, uploadAvatar } from './chat-api.js';
import { authErrorReason, isTemporaryAccount } from './temporary-access.js';

export const EMPTY_PROFILE = { displayName: null, avatarUrl: null };

export function createAccountController({
  getEpoch,
  getAccount,
  getProfileState,
  isLoggingOut,
  onPatch,
  onExpired,
  onLoggedOut,
  onPasswordChanged,
  onLogoutError,
}) {
  let profileReqId = 0;
  let profileController = null;
  let writeController = null;

  function abort() {
    profileReqId += 1;
    profileController?.abort();
    writeController?.abort();
    profileController = null;
    writeController = null;
  }

  function beginWrite() {
    writeController?.abort();
    writeController = new AbortController();
    return writeController.signal;
  }

  async function loadProfile(epoch = getEpoch()) {
    if (!getAccount() || epoch !== getEpoch()) return;
    profileController?.abort();
    const controller = new AbortController();
    profileController = controller;
    const reqId = ++profileReqId;
    onPatch({ profileState: 'loading', profileError: '' });
    try {
      const profile = await fetchProfile(controller.signal);
      if (epoch !== getEpoch() || reqId !== profileReqId) return;
      profileController = null;
      onPatch({ profile, profileState: 'ready', profileError: '' });
    } catch (failure) {
      if (epoch !== getEpoch() || reqId !== profileReqId) return;
      profileController = null;
      if (failure.status === 401) return onExpired(authErrorReason(failure), failure);
      onPatch({ profileState: 'error', profileError: failure.message || '个人资料加载失败，请稍后重试。' });
    }
  }

  async function saveProfile(displayName) {
    const epoch = getEpoch();
    if (!getAccount()) return { stale: true };
    const signal = beginWrite();
    try {
      const updated = await updateProfile(displayName, signal);
      if (epoch !== getEpoch()) return { stale: true };
      writeController = null;
      onPatch({
        profile: updated, profileState: 'ready', profileError: '',
        status: '个人资料已更新', error: '', activeModal: null,
      });
      return { stale: false };
    } catch (err) {
      if (epoch !== getEpoch()) return { stale: true };
      writeController = null;
      if (err.status === 401) {
        onExpired(authErrorReason(err), err);
        return { stale: true };
      }
      throw err;
    }
  }

  async function saveAvatar(file) {
    const epoch = getEpoch();
    if (!getAccount()) return { stale: true };
    const signal = beginWrite();
    try {
      const updated = await uploadAvatar(file, signal);
      if (epoch !== getEpoch()) return { stale: true };
      writeController = null;
      onPatch({
        profile: updated, profileState: 'ready', profileError: '',
        status: '头像已更新', error: '', activeModal: null,
      });
      return { stale: false };
    } catch (err) {
      if (epoch !== getEpoch()) return { stale: true };
      writeController = null;
      if (err.status === 401) {
        onExpired(authErrorReason(err), err);
        return { stale: true };
      }
      throw err;
    }
  }

  async function savePassword(currentPassword, newPassword) {
    const epoch = getEpoch();
    const email = getAccount()?.email || '';
    if (!getAccount()) return { stale: true };
    const signal = beginWrite();
    try {
      await changePassword(currentPassword, newPassword, signal);
      if (epoch !== getEpoch()) return { stale: true };
      writeController = null;
      onPasswordChanged(email);
      return { stale: false };
    } catch (err) {
      if (epoch !== getEpoch()) return { stale: true };
      writeController = null;
      if (err.status === 401) {
        onExpired(authErrorReason(err), err);
        return { stale: true };
      }
      throw err;
    }
  }

  async function handleAction(key) {
    if (['profile', 'avatar', 'password', 'connections'].includes(key)) {
      if (isTemporaryAccount(getAccount())) return;
      onPatch({ activeModal: key, drawerOpen: false });
      if (key === 'profile' && getProfileState() === 'error') loadProfile(getEpoch());
      return;
    }
    if (key !== 'logout' || isLoggingOut()) return;
    const epoch = getEpoch();
    onPatch({ loggingOut: true, error: '' });
    try {
      await logoutSession();
      if (epoch !== getEpoch()) return;
      onLoggedOut();
    } catch (failure) {
      if (epoch !== getEpoch()) return;
      onPatch({ loggingOut: false });
      onLogoutError?.(failure);
    }
  }

  return { abort, loadProfile, saveProfile, saveAvatar, savePassword, handleAction };
}
