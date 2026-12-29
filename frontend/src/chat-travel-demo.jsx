export { createTravelController as createController } from './chat-travel.js';
export { TravelTaskPortals as TaskPortals } from './chat-travel.jsx';
export { TravelApprovalsWidget as HeaderWidget } from './chat-travel-approvals.jsx';

export const welcome = {
  description: '发条消息开始对话。你可以直接询问制度细则、报销标准，或让我为你设置定时提醒。',
  prompts: [
    { key: 'hotel', label: '出差住宿报销标准是什么？', prompt: '出差住宿报销标准是什么？' },
    { key: 'remind', label: '明天上午九点提醒我提交周报', prompt: '帮我设一个明天上午九点的提醒，提交周报' },
    { key: 'ticket', label: '电子客票报销需要哪些材料？', prompt: '电子客票报销需要哪些材料？' },
  ],
};
