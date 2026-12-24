import ports from './backend/console-ports.json' with { type: 'json' };

export { host, listenFixed, shellLog } from './backend/console-listener.mjs';

export const apps = {
  admin: { label: '管理台', page: 'index.html', port: 5173 },
  chat: { label: '网页聊天', page: 'chat.html', port: 9090 },
};

export const apiPort = ports.defaultAdminPort;
