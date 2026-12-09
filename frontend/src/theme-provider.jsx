import React from 'react';
import { theme } from 'antd';
import { StyleProvider } from '@ant-design/cssinjs';
import antdZhRaw from 'antd/locale/zh_CN.js';
import { XProvider } from '@ant-design/x';
import xZhRaw from '@ant-design/x/es/locale/zh_CN.js';

const LOCALE = { ...(antdZhRaw?.default ?? antdZhRaw), ...(xZhRaw?.default ?? xZhRaw) };
const TOKENS = [
  ['colorPrimary', '--accent'], ['colorPrimaryHover', '--accent-hover'],
  ['colorBgBase', '--bg-base'], ['colorBgLayout', '--bg-base'],
  ['colorBgContainer', '--bg-elevated'], ['colorBgElevated', '--bg-elevated'],
  ['colorFillSecondary', '--bg-subtle'], ['colorFillTertiary', '--hover-bg'],
  ['colorText', '--text-primary'], ['colorTextSecondary', '--text-secondary'], ['colorTextTertiary', '--text-tertiary'],
  ['colorBorder', '--control-border'], ['colorBorderSecondary', '--separator'],
  ['colorError', '--danger'], ['colorSuccess', '--accent'], ['colorLink', '--accent'],
  ['colorLinkHover', '--accent-hover'], ['boxShadowSecondary', '--shadow-card'],
];

function readCssTokens() {
  if (typeof document === 'undefined' || !document.documentElement) return {};
  const css = getComputedStyle(document.documentElement);
  const out = {};
  for (const [token, varName] of TOKENS) {
    const val = css.getPropertyValue(varName).trim();
    if (val) out[token] = val;
  }
  return out;
}

export function EchoThemeProvider({ children }) {
  const mq = typeof window !== 'undefined' ? window.matchMedia?.('(prefers-color-scheme: dark)') : null;
  const [dark, setDark] = React.useState(Boolean(mq?.matches));

  React.useEffect(() => {
    if (!mq) return undefined;
    const onChange = event => setDark(event.matches);
    mq.addEventListener?.('change', onChange);
    return () => mq.removeEventListener?.('change', onChange);
  }, []);

  const cfg = React.useMemo(() => ({
    algorithm: dark ? theme.darkAlgorithm : theme.defaultAlgorithm,
    token: { fontSize: 15, lineHeight: 1.6, borderRadius: 10, borderRadiusLG: 16, ...readCssTokens() },
  }), [dark]);

  return (
    <StyleProvider mock="server">
      <XProvider theme={cfg} locale={LOCALE} button={{ autoInsertSpace: false }}>
        {children}
      </XProvider>
    </StyleProvider>
  );
}
