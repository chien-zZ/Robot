import nodemailer from 'nodemailer';
import { normalizeAccountEmail } from './console-accounts.mjs';
import { problem } from './http-errors.mjs';

const nonempty = value => typeof value === 'string' && value.length > 0 && value.length <= 1024 && !/[\r\n\0]/u.test(value);
const hostname = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu;

function publicSettings(settings) {
  if (!settings) return { enabled: false };
  const { host, port, secure, user, from } = settings;
  return { enabled: true, host, port, secure, user, from };
}

export function consoleSmtp(store, transport = options => nodemailer.createTransport(options)) {
  return {
    async settings() { return publicSettings(await store.smtpSettings()); },
    async save({ enabled, host, port, secure, user, password, from }) {
      const sender = normalizeAccountEmail(from);
      if (enabled !== false && (enabled !== true || !nonempty(host) || host.length > 253 || !hostname.test(host)
        || !Number.isInteger(port) || port < 1 || port > 65535 || typeof secure !== 'boolean' || !sender
        || !nonempty(user) || !nonempty(password))) throw problem(422, '请输入完整有效的 SMTP 设置');
      const settings = enabled ? { host, port, secure, user, password, from: sender } : null;
      await store.saveSmtpSettings(settings);
      return publicSettings(settings);
    },
    async sendCode(email, code) {
      const settings = await store.smtpSettings();
      if (!settings) throw Error('SMTP is disabled');
      const { host, port, secure, user, password, from } = settings;
      const client = transport({ host, port, secure, requireTLS: true, auth: { user, pass: password },
        connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000, dnsTimeout: 10000 });
      await client.sendMail({ from, to: email, subject: '回声注册验证码', text: `验证码为 ${code}，10 分钟内有效。` });
    },
  };
}
