import React from 'react';
import { flushSync } from 'react-dom';
import { Button, Input } from 'antd';
import { fetchSession, navigateExternal } from './auth.js';
import { isTemporaryAccount } from './temporary-access.js';
import { requestJson } from './http.js';
import { formatMcpTime } from './mcp-api.js';
import { rememberMcpReturn } from './mcp-return.js';
import { watchActiveSession } from './session-changes.js';

const base = '/api/me/mcp';

function connectionError(error, action) {
  if (error.kind === 'account') return '登录账号已变化，请刷新页面后重新核对。';
  if (error.kind === 'owner' || (!action && error.status === 422)) return '无法核对授权列表所属账号，请刷新页面。';
  if (!action && !error.status && error.kind === 'invalid_response') return '授权列表格式异常，请重新加载。';
  if (error.status === 403) return action ? '当前账号无权更改此授权。' : '当前账号无权查看授权列表。';
  if (error.status === 404) return '服务已移除，请刷新列表。';
  if (error.status === 409) return '账号或服务配置已更新，请刷新页面后重新核对。';
  if (error.status === 422 && action) {
    if (action === 'oauth') return '无法启动授权，请联系管理员核对 OAuth 配置。';
    if (action === 'revoke') return '无法断开此服务，请重新加载列表。';
    return error.field === 'expiresAt' ? '请选择将来的到期时间。' : '请核对个人令牌后重新授权。';
  }
  if (error.kind === 'network') return '网络连接中断，请重新加载并核对授权状态。';
  if (action === 'oauth') return '无法打开授权页面，请重新加载列表。';
  return action ? '无法确认操作结果，请重新加载并核对授权状态。' : '无法加载授权列表，请稍后重试。';
}

const grants = {
  active: { order: 0, label: '已授权' },
  uncertain: { order: 1, label: '待核对' },
  expired: { order: 1, label: '已过期' },
  available: { order: 2, label: '未授权' },
};

function grantState(server, now) {
  if (!server.connected) return server.expiresAt ? 'expired' : 'available';
  // A clock mismatch must neither reveal the account nor trigger a loop of immediate reads.
  return server.expiresAt && Date.parse(server.expiresAt) <= now ? 'uncertain' : 'active';
}

function watchGrantExpiry(servers, selectedId, refresh) {
  let deadline = Infinity;
  for (const server of servers || []) {
    if (selectedId && server.id !== selectedId) continue;
    if (server.state === 'active' && server.expiresAt) deadline = Math.min(deadline, Date.parse(server.expiresAt));
  }
  if (!Number.isFinite(deadline)) return;
  const maxTimeout = 2 ** 31 - 1;
  let timer;
  function schedule() {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return refresh();
    timer = setTimeout(schedule, Math.min(remaining, maxTimeout));
  }
  schedule();
  return () => clearTimeout(timer);
}

async function checkAccount(accountId, signal) {
  if (signal.aborted) return;
  const current = await fetchSession(signal);
  if (current?.id !== accountId || current.mustChangePassword || isTemporaryAccount(current)) throw Object.assign(Error(), { kind: 'account' });
}

async function getConnections(accountId, signal) {
  const data = await requestJson(base, { signal, cache: 'no-store', headers: { 'X-Expected-Account-Id': accountId } });
  if (!accountId || data?.accountId !== accountId) throw Object.assign(Error(), { kind: 'owner' });
  if (!Array.isArray(data?.servers) || !data.servers.every(server =>
    typeof server?.id === 'string' && server.id.trim() && typeof server.name === 'string' && server.name.trim() &&
    Number.isSafeInteger(server.revision) && server.revision > 0 && typeof server.connected === 'boolean' && typeof server.oauth === 'boolean' &&
    (server.expiresAt === null || (typeof server.expiresAt === 'string' && Number.isFinite(Date.parse(server.expiresAt))))) ||
    new Set(data.servers.map(server => server.id)).size !== data.servers.length) {
    throw Object.assign(Error(), { kind: 'invalid_response' });
  }
  await checkAccount(accountId, signal);
  const now = Date.now();
  return data.servers.map(server => ({ ...server, state: grantState(server, now) }))
    .sort((a, b) => grants[a.state].order - grants[b.state].order);
}

async function changeConnection(accountId, server, action, fields, signal, threadId) {
  const data = await requestJson(`${base}/${encodeURIComponent(server.id)}/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...fields, revision: server.revision, accountId }),
    signal,
  });
  if (action !== 'oauth') {
    if (data?.ok !== true) throw Error('未收到确认');
    return;
  }
  const url = new URL(data.authorizationUrl);
  const loopback = url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port;
  if ((!loopback && url.protocol !== 'https:') || url.username || url.password) throw Error('授权地址无效');
  await checkAccount(accountId, signal);
  if (signal.aborted) return;
  rememberMcpReturn(accountId, threadId, data.returnId, url);
  navigateExternal(url.href);
}

function TokenForm({ submit, close, oauth, actionLabel }) {
  const [error, setError] = React.useState('');
  const [attempt, resetSecret] = React.useReducer(n => n + 1, 0);
  const form = React.useRef(null);
  React.useLayoutEffect(() => {
    const secret = form.current.elements.secret;
    return () => { secret.value = ''; };
  }, [attempt]);
  function onSubmit(event) {
    event.preventDefault();
    const { secret, expiry } = event.currentTarget.elements;
    const token = secret.value;
    secret.value = '';
    resetSecret();
    if (!token.trim()) return setError('请输入个人令牌。');
    if (!expiry.validity.valid || (expiry.value && !(Date.parse(expiry.value) > Date.now()))) {
      expiry.focus();
      return setError('请选择将来的到期时间，并重新输入个人令牌。');
    }
    submit('connect', { secret: token, ...(expiry.value && { expiresAt: new Date(expiry.value).toISOString() }) });
  }
  return (
    <form ref={form} className="account-modal-form" onSubmit={onSubmit} autoComplete="off" noValidate>
      <div className="account-field">
        <label htmlFor="mcp-secret">{oauth && '或使用'}个人 Bearer 令牌</label>
        <Input key={attempt} id="mcp-secret" name="secret" type="password" autoComplete="off" required aria-describedby="token-hint" />
        <small id="token-hint" className="account-field-hint">令牌由服务端加密保存，请勿发到聊天中。</small>
      </div>
      <div className="account-field">
        <label htmlFor="mcp-expiry">到期时间（本地时间，选填）</label>
        <Input id="mcp-expiry" name="expiry" type="datetime-local" />
      </div>
      {error && <div role="alert" className="account-inline-alert">{error}</div>}
      <div className="account-modal-actions">
        <Button className="secondary" onClick={close}>取消</Button>
        <Button className="primary" type="primary" htmlType="submit" aria-label={actionLabel('确认授权')}>确认授权</Button>
      </div>
    </form>
  );
}

function BoundAccount({ server }) {
  const { id, displayName } = server.boundAccount ?? {};
  if (server.state !== 'active' || !server.oauth || typeof id !== 'string' || !id.trim() ||
      typeof displayName !== 'string' || !displayName.trim()) return null;
  return (
    <span className="account-field-hint personal-account">
      <span>绑定账号</span>
      <bdi>{displayName}</bdi>
      <bdi>{id}</bdi>
    </span>
  );
}

function Connection({ server, duplicate, mode, select, run, busy }) {
  const { expiresAt, oauth, name } = server;
  const row = React.useRef(null);
  const previous = React.useRef(null);
  React.useLayoutEffect(() => {
    if (busy) return;
    if (mode || previous.current) {
      const target = !mode && row.current.querySelector(`[data-mode="${previous.current}"]`);
      (target || row.current.querySelector('button,input'))?.focus();
    }
    previous.current = mode;
  }, [mode, busy]);
  const { state } = server;
  const hasGrant = state !== 'available';
  const label = duplicate ? `${name} ${server.id}` : name;
  const actionLabel = text => duplicate ? `${text} ${label}` : undefined;
  const authorize = hasGrant ? '重新授权' : '去授权';
  const submit = (action, fields) => run(server, action, fields);
  const direct = oauth && !hasGrant;
  const open = mode => select({ id: server.id, mode });
  const close = () => select(null);
  return (
    <section ref={row} className="personal-connection" aria-label={label}>
      <div className="personal-connection-head">
        <div className="account-field">
          <strong>{name}</strong>
          {duplicate && <small className="account-field-hint">{server.id}</small>}
          {!busy && (
            <span className="account-field-hint personal-grant" data-state={state}>
              <span>{grants[state].label}</span>
              {expiresAt && <time dateTime={expiresAt}>{formatMcpTime(expiresAt)} 到期</time>}
            </span>
          )}
          {!busy && <BoundAccount server={server} />}
        </div>
        {!mode && !busy && (
          <div className="personal-actions">
            <Button className="secondary" data-mode="authorize" aria-label={actionLabel(authorize)}
              onClick={() => direct ? submit('oauth') : open('authorize')}>
              {authorize}
            </Button>
            {direct && (
              <Button className="quiet" data-mode="token" aria-label={actionLabel('使用令牌')} onClick={() => open('token')}>
                使用令牌
              </Button>
            )}
            {hasGrant && (
              <Button className="quiet destructive" data-mode="revoke" danger aria-label={actionLabel('断开')} onClick={() => open('revoke')}>
                断开
              </Button>
            )}
          </div>
        )}
      </div>
      {(mode === 'authorize' || mode === 'token') && !busy && (
        <>
          {hasGrant && <small className="account-field-hint">重新授权后，回声将用新授权替换原授权。</small>}
          {oauth && hasGrant && (
            <Button className="secondary" aria-label={actionLabel('前往服务授权')} onClick={() => submit('oauth')}>前往服务授权</Button>
          )}
          <TokenForm submit={submit} close={close} oauth={oauth && hasGrant} actionLabel={actionLabel} />
        </>
      )}
      {mode === 'revoke' && !busy && (
        <>
          <p className="account-field-hint">断开仅移除回声中的授权。若要撤销令牌，请前往签发方操作。</p>
          <div className="account-modal-actions">
            <Button className="secondary" onClick={close}>取消</Button>
            <Button className="danger" danger aria-label={actionLabel('确认断开')} onClick={() => submit('revoke')}>确认断开</Button>
          </div>
        </>
      )}
    </section>
  );
}

export function PersonalConnections({ accountId, threadId, result, onExpired }) {
  const [servers, setServers] = React.useState(null);
  const [active, select] = React.useState(null);
  const [busy, setBusy] = React.useState(true);
  const [error, setError] = React.useState(null);
  const [failedReturn, setFailedReturn] = React.useState(result?.failed && result.correlated);
  const request = React.useRef(null);

  async function run(server, action, fields) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    let reading = !action;
    setBusy(true);
    setError(null);
    try {
      if (action) {
        setFailedReturn(false);
        await changeConnection(accountId, server, action, fields, signal, threadId);
        if (signal.aborted || action === 'oauth') return;
        reading = true;
      }
      const fresh = await getConnections(accountId, signal);
      if (signal.aborted) return;
      setServers(fresh);
      select(null);
    } catch (failure) {
      if (signal.aborted) return;
      if (failure.status === 401) return onExpired({ status: 401, code: failure.code });
      select(null);
      setServers(null);
      const blocked = failure.kind === 'account' || (reading && failure.status === 403);
      setError({ message: connectionError(failure, reading ? null : action), blocked });
    } finally {
      if (!signal.aborted) setBusy(false);
      if (request.current === controller) request.current = null;
    }
  }

  React.useLayoutEffect(() => {
    const abort = () => {
      request.current?.abort();
      request.current = null;
    };
    const stop = watchActiveSession(() => flushSync(() => {
      abort();
      setServers(null);
      select(null);
      setError(null);
      setBusy(true);
    }), initial => {
      if (!initial || !result?.failed || result.correlated) return run();
      setBusy(false);
      setError({ message: '授权未完成。请重新加载列表后再次授权。' });
    });
    return () => {
      stop();
      abort();
    };
  }, [accountId]);

  React.useLayoutEffect(() => watchGrantExpiry(busy ? null : servers, active?.id, run), [accountId, servers, active, busy]);
  const nameCounts = new Map();
  for (const { name } of servers || []) nameCounts.set(name, (nameCounts.get(name) || 0) + 1);
  return (
    <div className="account-modal-form personal-connections" aria-busy={busy}>
      {failedReturn && !active && !busy && <div role="alert" className="account-inline-alert">授权未完成，请重新授权。</div>}
      {busy && <p role="status" className="account-modal-note">{servers ? '正在更新授权…' : '正在加载授权列表…'}</p>}
      {error && <div role="alert" className="account-inline-alert">{error.message}</div>}
      {error && !error.blocked && <Button className="secondary" onClick={() => run()}>重新加载</Button>}
      {servers?.length === 0 && <p className="account-modal-note">暂无可授权的服务。请联系管理员启用需要个人授权的工具。</p>}
      {servers?.length > 0 && !busy && <p className="account-field-hint">仅当前账号可用，每次写入需单独确认。</p>}
      {servers?.filter(server => !active || active.id === server.id).map(server => (
        <Connection key={server.id} server={server} duplicate={nameCounts.get(server.name) > 1}
          mode={active?.mode} select={select} run={run} busy={busy} />
      ))}
    </div>
  );
}
