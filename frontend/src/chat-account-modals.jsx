import React from 'react';
import { Avatar, Button, Modal } from 'antd';
import { PASSWORD_RULE, validPassword } from './auth.js';
import {
  AVATAR_MAX_BYTES, AVATAR_MIME_TYPES,
  accountDisplayName, accountInitial, normalizeDisplayName, validateDisplayNameError,
} from './chat-api.js';

const MODAL_CLASS_NAMES = {
  root: 'account-modal-root',
  mask: 'account-modal-mask',
  wrapper: 'account-modal-wrap',
  container: 'account-modal-container',
  header: 'account-modal-header',
  title: 'account-modal-title',
  body: 'account-modal-body',
};

const EYE_OPEN = [
  'M2 9s2.7-4.5 7-4.5S16 9 16 9s-2.7 4.5-7 4.5S2 9 2 9Z',
  'M9 11.25a2.25 2.25 0 1 0 0-4.5 2.25 2.25 0 0 0 0 4.5Z',
];
const EYE_CLOSED = [
  'M2.5 2.5l13 13',
  'M7.4 7.45a2.25 2.25 0 0 0 3.15 3.15',
  'M5.6 5.65C3.4 6.75 2 9 2 9s2.7 4.5 7 4.5c1.25 0 2.4-.3 3.4-.8',
  'M8.3 4.54c.23-.03.46-.04.7-.04 4.3 0 7 4.5 7 4.5a11.7 11.7 0 0 1-1.95 2.35',
];

function EyeGlyph({ visible }) {
  return (
    <svg viewBox="0 0 18 18" width="18" height="18" fill="none" aria-hidden="true">
      {(visible ? EYE_OPEN : EYE_CLOSED).map(d => (
        <path key={d} d={d} stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      ))}
    </svg>
  );
}

function PasswordInputField({
  id, label, value, onChange, autocomplete, placeholder, hint, error, showLabel, hideLabel,
}) {
  const [visible, setVisible] = React.useState(false);
  const toggleLabel = visible ? hideLabel : showLabel;
  const describedBy = [hint ? `${id}-hint` : '', `${id}-error`].filter(Boolean).join(' ');
  return (
    <div className="account-field">
      <label htmlFor={id}>{label}</label>
      <div className="password-field">
        <input
          id={id}
          type={visible ? 'text' : 'password'}
          value={value}
          autoComplete={autocomplete}
          placeholder={placeholder}
          aria-invalid={error ? 'true' : 'false'}
          aria-describedby={describedBy}
          onChange={event => onChange(event.target.value)}
        />
        <button
          type="button"
          className="password-toggle"
          aria-controls={id}
          aria-pressed={visible}
          aria-label={toggleLabel}
          title={toggleLabel}
          onClick={() => setVisible(v => !v)}
        >
          <EyeGlyph visible={visible} />
        </button>
      </div>
      {hint ? <small id={`${id}-hint`} className="account-field-hint">{hint}</small> : null}
      <p id={`${id}-error`} className="field-error" role="alert">{error}</p>
    </div>
  );
}

function ProfileForm({ account, profile, profileState, profileError, onRetryProfile, onSaveProfile, onClose }) {
  const mountedRef = React.useRef(true);
  const [displayName, setDisplayName] = React.useState(profile?.displayName || '');
  const [fieldError, setFieldError] = React.useState('');
  const [formError, setFormError] = React.useState('');
  const [saving, setSaving] = React.useState(false);

  React.useEffect(() => () => { mountedRef.current = false; }, []);
  React.useEffect(() => {
    setDisplayName(profile?.displayName || '');
  }, [profile?.displayName]);

  const handleSubmit = async event => {
    event.preventDefault();
    const errText = validateDisplayNameError(displayName);
    if (errText) {
      setFieldError(errText);
      return;
    }
    const trimmed = normalizeDisplayName(displayName);
    setFieldError('');
    setFormError('');
    setSaving(true);
    try {
      await onSaveProfile(trimmed);
    } catch (err) {
      if (!mountedRef.current) return;
      if (err.status === 422) setFieldError(err.message);
      else setFormError(err.message || '保存失败，请稍后重试。');
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  return (
    <form className="account-modal-form" onSubmit={handleSubmit} noValidate>
      {profileState === 'error' ? (
        <div className="account-inline-alert" role="alert">
          <span>{profileError || '个人资料加载失败。'}</span>
          {onRetryProfile ? (
            <Button type="default" size="small" className="secondary account-inline-retry" onClick={onRetryProfile}>重新加载</Button>
          ) : null}
        </div>
      ) : null}
      {formError ? <p className="field-error" role="alert">{formError}</p> : null}
      <div className="account-field">
        <span className="account-field-label">当前邮箱</span>
        <p className="account-readonly-value">{account?.email || '—'}</p>
      </div>
      <div className="account-field">
        <label htmlFor="profile-display-name">显示名称</label>
        <input
          id="profile-display-name"
          type="text"
          value={displayName}
          placeholder="请输入 1–60 个字符"
          aria-invalid={fieldError ? 'true' : 'false'}
          aria-describedby="profile-name-hint profile-name-error"
          onChange={event => {
            setDisplayName(event.target.value);
            if (fieldError) setFieldError('');
          }}
        />
        <small id="profile-name-hint" className="account-field-hint">1–60 个字符，将展示在顶部右侧账号区。</small>
        <p id="profile-name-error" className="field-error" role="alert">{fieldError}</p>
      </div>
      <div className="account-modal-actions">
        <Button type="default" className="secondary" disabled={saving} onClick={onClose}>取消</Button>
        <Button type="primary" htmlType="submit" className="primary" loading={saving} disabled={saving}>
          {saving ? '保存中…' : '保存资料'}
        </Button>
      </div>
    </form>
  );
}

function AvatarForm({ account, profile, onUploadAvatar, onClose }) {
  const mountedRef = React.useRef(true);
  const inputRef = React.useRef(null);
  const [selectedFile, setSelectedFile] = React.useState(null);
  const [previewUrl, setPreviewUrl] = React.useState('');
  const [imgFailed, setImgFailed] = React.useState(false);
  const [error, setError] = React.useState('');
  const [uploading, setUploading] = React.useState(false);

  React.useEffect(() => () => { mountedRef.current = false; }, []);
  React.useEffect(() => () => {
    if (previewUrl) URL.revokeObjectURL?.(previewUrl);
  }, [previewUrl]);

  const displayName = accountDisplayName(account, profile);
  const initial = accountInitial(account, profile);
  const currentSrc = previewUrl || (!imgFailed && profile?.avatarUrl ? profile.avatarUrl : undefined);

  const handleFileChange = event => {
    const file = event.target.files?.[0];
    if (!file) return;
    setError('');
    if (!AVATAR_MIME_TYPES.has(file.type)) {
      setError('仅支持 PNG、JPEG 或 WebP 格式图片。');
      event.target.value = '';
      return;
    }
    if (file.size > AVATAR_MAX_BYTES) {
      setError('图片大小超过 2 MiB 限制，请压缩后重试。');
      event.target.value = '';
      return;
    }
    if (previewUrl) URL.revokeObjectURL?.(previewUrl);
    const nextUrl = typeof URL?.createObjectURL === 'function' ? URL.createObjectURL(file) : '';
    setSelectedFile(file);
    setPreviewUrl(nextUrl);
    setImgFailed(false);
  };

  const handleUpload = async event => {
    event.preventDefault();
    if (!selectedFile || uploading) return;
    setError('');
    setUploading(true);
    try {
      await onUploadAvatar(selectedFile);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err.message || '头像上传失败，请稍后重试。');
    } finally {
      if (mountedRef.current) setUploading(false);
    }
  };

  return (
    <form className="account-modal-form" onSubmit={handleUpload} noValidate>
      <div className="account-avatar-stage">
        <Avatar
          className="account-avatar-preview"
          size={84}
          src={currentSrc}
          alt={displayName}
          onError={() => {
            setImgFailed(true);
            return false;
          }}
        >
          {initial}
        </Avatar>
        <div className="account-avatar-controls">
          <input
            ref={inputRef}
            id="avatar-file-input"
            type="file"
            accept="image/png,image/jpeg,image/webp"
            className="sr-only"
            onChange={handleFileChange}
          />
          <Button type="default" className="secondary" disabled={uploading} onClick={() => inputRef.current?.click()}>
            选择图片
          </Button>
          <small className="account-field-hint">
            {selectedFile ? `已选择：${selectedFile.name}` : '支持 PNG、JPEG 或 WebP，最大 2 MiB，边长不超过 4096 像素。'}
          </small>
        </div>
      </div>
      <p id="avatar-upload-error" className="field-error" role="alert">{error}</p>
      <div className="account-modal-actions">
        <Button type="default" className="secondary" disabled={uploading} onClick={onClose}>取消</Button>
        <Button type="primary" htmlType="submit" className="primary" loading={uploading} disabled={!selectedFile || uploading}>
          {uploading ? '正在上传…' : '上传头像'}
        </Button>
      </div>
    </form>
  );
}

function PasswordForm({ onChangePassword, onClose }) {
  const mountedRef = React.useRef(true);
  const [currentPassword, setCurrentPassword] = React.useState('');
  const [newPassword, setNewPassword] = React.useState('');
  const [confirmPassword, setConfirmPassword] = React.useState('');
  const [errors, setErrors] = React.useState({ current: '', next: '', confirm: '', form: '' });
  const [submitting, setSubmitting] = React.useState(false);

  React.useEffect(() => () => { mountedRef.current = false; }, []);

  const handleSubmit = async event => {
    event.preventDefault();
    const nextErrs = {
      current: currentPassword ? '' : '请输入当前密码',
      next: !newPassword ? '请设置新密码' : (validPassword(newPassword) ? '' : PASSWORD_RULE),
      confirm: !confirmPassword ? '请再次输入新密码' : (confirmPassword !== newPassword ? '两次输入的新密码不一致' : ''),
      form: '',
    };
    setErrors(nextErrs);
    if (nextErrs.current || nextErrs.next || nextErrs.confirm) return;
    setSubmitting(true);
    try {
      await onChangePassword(currentPassword, newPassword);
    } catch (err) {
      if (!mountedRef.current) return;
      if (err.status === 422 && err.field === 'currentPassword') {
        setErrors(prev => ({ ...prev, current: err.message }));
      } else if (err.status === 422 && err.field === 'newPassword') {
        setErrors(prev => ({ ...prev, next: err.message }));
      } else {
        setErrors(prev => ({ ...prev, form: err.message || '修改密码失败，请稍后重试。' }));
      }
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  };

  return (
    <form className="account-modal-form" onSubmit={handleSubmit} noValidate>
      <p className="account-modal-note">修改成功后当前会话会失效，需要使用新密码重新登录。</p>
      {errors.form ? <p className="field-error" role="alert">{errors.form}</p> : null}
      <PasswordInputField
        id="account-current-password"
        label="当前密码"
        value={currentPassword}
        autocomplete="current-password"
        placeholder="请输入当前密码"
        error={errors.current}
        showLabel="显示当前密码"
        hideLabel="隐藏当前密码"
        onChange={val => {
          setCurrentPassword(val);
          if (errors.current || errors.form) setErrors(prev => ({ ...prev, current: '', form: '' }));
        }}
      />
      <PasswordInputField
        id="account-new-password"
        label="新密码"
        value={newPassword}
        autocomplete="new-password"
        placeholder="8–20 位，含字母、数字和英文标点"
        hint="8–20 位，须包含英文字母、数字和英文标点，不能含空格；支持粘贴与密码管理器。"
        error={errors.next}
        showLabel="显示新密码"
        hideLabel="隐藏新密码"
        onChange={val => {
          setNewPassword(val);
          setErrors(prev => ({ ...prev, next: '', confirm: prev.confirm === '两次输入的新密码不一致' ? '' : prev.confirm, form: '' }));
        }}
      />
      <PasswordInputField
        id="account-confirm-password"
        label="再次输入新密码"
        value={confirmPassword}
        autocomplete="new-password"
        placeholder="请再次输入新密码"
        error={errors.confirm}
        showLabel="显示再次输入的新密码"
        hideLabel="隐藏再次输入的新密码"
        onChange={val => {
          setConfirmPassword(val);
          if (errors.confirm || errors.form) setErrors(prev => ({ ...prev, confirm: '', form: '' }));
        }}
      />
      <div className="account-modal-actions">
        <Button type="default" className="secondary" disabled={submitting} onClick={onClose}>取消</Button>
        <Button type="primary" htmlType="submit" className="primary" loading={submitting} disabled={submitting}>
          {submitting ? '正在修改…' : '确认修改'}
        </Button>
      </div>
    </form>
  );
}

export const CONNECTIONS_TITLE = '授权列表';

const MODAL_TITLES = {
  connections: CONNECTIONS_TITLE,
  profile: '个人资料',
  avatar: '更换头像',
  password: '修改密码',
};

export function AccountModalHost({
  modalEl, sessionKey, activeModal, account, profile, profileState, profileError,
  onRetryProfile, onSaveProfile, onUploadAvatar, onChangePassword, onClose, connections,
}) {
  const title = MODAL_TITLES[activeModal] || '';
  return (
    <Modal
      open={Boolean(activeModal)}
      title={title}
      centered
      destroyOnHidden
      transitionName=""
      maskTransitionName=""
      footer={null}
      onCancel={onClose}
      getContainer={modalEl ? () => modalEl : undefined}
      classNames={MODAL_CLASS_NAMES}
    >
      {activeModal === 'connections' ? connections : null}
      {activeModal === 'profile' ? (
        <ProfileForm
          key={`profile-${sessionKey}`}
          account={account}
          profile={profile}
          profileState={profileState}
          profileError={profileError}
          onRetryProfile={onRetryProfile}
          onSaveProfile={onSaveProfile}
          onClose={onClose}
        />
      ) : null}
      {activeModal === 'avatar' ? (
        <AvatarForm
          key={`avatar-${sessionKey}`}
          account={account}
          profile={profile}
          onUploadAvatar={onUploadAvatar}
          onClose={onClose}
        />
      ) : null}
      {activeModal === 'password' ? (
        <PasswordForm
          key={`password-${sessionKey}`}
          onChangePassword={onChangePassword}
          onClose={onClose}
        />
      ) : null}
    </Modal>
  );
}
