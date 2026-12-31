import { api, button, element as el } from './ui.js';
import { handleAdminLoadError, renderAdminLoading } from './users.js';

const MODE_LABELS = {
  model: '大模型回复',
  knowledge: '知识库问答',
};

const WORKFLOW_META = {
  chat: { title: '网页对话', desc: '在独立私有会话中提问、追问与流式查看回复。' },
  knowledge: { title: '演示资料问答', desc: '检索并引用面试演示工作区（interview-demo）中的共享资料。' },
  preferences: { title: '个人偏好记忆', desc: '在同一通行证内记录、查看与忘却本人偏好。' },
  reminders: { title: '定时提醒', desc: '在本人对话内创建、查看与取消一次性提醒。' },
  tasks: { title: '普通任务与本地工具', desc: '使用时间、计算与网页读取等安全本地工具。' },
};

function modeLabel(mode) {
  return Object.hasOwn(MODE_LABELS, mode) ? MODE_LABELS[mode] : '未启用模型';
}

function buildMetricCard(label, value, detail, tone = '') {
  const card = el('article', null, 'demo-config-card');
  const head = el('div', null, 'demo-config-head');
  head.append(el('span', label, 'demo-config-label'));
  const badge = el('span', value, tone ? `tag ${tone}` : 'tag');
  head.append(badge);
  card.append(head, el('p', detail, 'demo-config-desc'));
  return card;
}

export function renderDemoForbidden(ui, requestedLabel) {
  const panel = el('section', null, 'panel empty-state admin-state-panel demo-forbidden-panel');
  const title = requestedLabel ? `演示管理员无权访问「${requestedLabel}」` : '演示管理员无权访问此页面';
  const desc = el(
    'p',
    '临时演示管理员仅可浏览脱敏配置概览、本人产生的请求追踪以及已授权的演示对话能力；真实密钥、模型配置、发信设置、账号与通行证管理均仅限正式管理员操作。',
  );
  const actions = el('div', null, 'actions');
  actions.append(
    button('返回演示概览', () => { location.hash = 'demo'; }, 'primary'),
    button('查看本人请求追踪', () => { location.hash = 'traces'; }, 'secondary'),
  );
  panel.append(el('h2', title), desc, actions);
  ui.view.replaceChildren(panel);
}

function buildWorkflowsPanel(config) {
  const workflowsPanel = el('section', null, 'panel demo-workflows-panel');
  workflowsPanel.append(
    el('h2', '已授权的演示工作流'),
    el('p', '所有对话、偏好与追踪数据均严格绑定至当前临时通行证，与其他访客及正式账号完全隔离。', 'demo-panel-sub'),
  );
  const list = el('ul', null, 'demo-workflow-list');
  const items = Array.isArray(config?.workflows) ? config.workflows : [];
  if (!items.length) {
    workflowsPanel.append(el('p', '当前未声明可用演示工作流。', 'demo-panel-sub'));
    return workflowsPanel;
  }
  for (const key of items) {
    const meta = Object.hasOwn(WORKFLOW_META, key) ? WORKFLOW_META[key] : { title: String(key), desc: '已授权的演示能力。' };
    const li = el('li', null, 'demo-workflow-item');
    li.append(el('strong', meta.title), el('small', meta.desc));
    list.append(li);
  }
  workflowsPanel.append(list);
  return workflowsPanel;
}

export async function demoOverview(ui) {
  ui.setRefreshHidden?.(true);
  ui.view.replaceChildren(renderAdminLoading('演示概览', '正在加载脱敏演示配置…'));
  let config;
  try {
    config = await api('demo/config');
  } catch (error) {
    return handleAdminLoadError(ui, error, {
      heading: '无法加载演示概览',
      forbiddenHeading: '无权查看演示概览',
    });
  }
  if (!ui.fresh()) return;

  const wrap = el('div', null, 'demo-overview');
  const summaryPanel = el('section', null, 'panel demo-summary-panel');
  const head = el('header', null, 'demo-panel-head');
  const copy = el('div', null, 'demo-panel-copy');
  const summaryHeading = el('h2', '当前演示环境配置（已脱敏）');
  summaryHeading.id = 'demo-summary-title';
  copy.append(
    summaryHeading,
    el('p', '此处仅展示运行模式与已开放能力，不暴露上游地址、模型密钥、候选标识或其他用户数据。', 'demo-panel-sub'),
  );
  const headActions = el('div', null, 'actions');
  ui.dockRefresh?.(headActions, { describedBy: summaryHeading.id });
  headActions.append(button('查看本人请求追踪', () => { location.hash = 'traces'; }, 'secondary'));
  if (ui.chatUrl) {
    const chatLink = el('a', '前往网页对话', 'primary auth-link-btn');
    chatLink.href = ui.chatUrl;
    headActions.append(chatLink);
  }
  head.append(copy, headActions);

  const modeConfigured = Object.hasOwn(MODE_LABELS, config?.modelMode);
  const cards = el('div', null, 'demo-config-grid');
  cards.append(
    buildMetricCard(
      '当前回复模式',
      modeLabel(config?.modelMode),
      modeConfigured
        ? '仅公开回复模式名称，真实模型候选、推理配置与密钥均已隐藏。'
        : '当前尚未启用网页对话模型，请联系正式管理员在模型设置中完成配置。',
      modeConfigured ? 'active' : '',
    ),
    buildMetricCard(
      '知识库检索能力',
      config?.knowledge ? '已启用' : '未启用',
      config?.knowledge
        ? '访客对话可使用独立的 interview-demo 演示资料工作区进行检索与引用。'
        : '当前环境未启用知识库检索能力，仅支持常规对话与本地工具。',
      config?.knowledge ? 'active' : '',
    ),
  );
  summaryPanel.append(head, cards);

  const limitsPanel = el('section', null, 'panel demo-limits-panel');
  limitsPanel.append(
    el('h2', '受限范围说明'),
    el(
      'p',
      '外部 MCP 工具、模型内置联网搜索、差旅工单、知识库写入、发信配置、账号与通行证管理以及请求原始正文均对演示管理员关闭。',
      'demo-panel-sub',
    ),
  );

  wrap.append(summaryPanel, buildWorkflowsPanel(config), limitsPanel);
  ui.view.replaceChildren(wrap);
}
