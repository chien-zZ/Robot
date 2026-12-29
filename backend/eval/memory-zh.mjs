// 同一个窗口回放 56 轮，未列出的轮次由无关话题填充。轮号从 1 开始。
export const windows = [
  { platform: 'web', account: 'web-chat', kind: 'friend', chat: '101', values: ['3100', '4700', '松风厅', '流云厅'] },
  { platform: 'web', account: 'web-chat', kind: 'friend', chat: '102', values: ['2600', '3900', '海棠厅', '玉兰厅'] },
  { platform: 'web', account: 'web-chat', kind: 'friend', chat: '103', values: ['5200', '6800', '秋实厅', '春华厅'] },
  { platform: 'web', account: 'web-chat', kind: 'friend', chat: '104', values: ['1400', '2200', '明月厅', '清泉厅'] },
  { platform: 'web', account: 'web-chat', kind: 'friend', chat: '105', values: ['6100', '7300', '白鹭厅', '青竹厅'] },
];

const distractions = ['海报配色', '现场灯光', '签到流程', '话筒试音', '午餐菜单', '座位安排', '摄影分工', '茶歇时间'];

export function dialogue({ values: [initial, current, firstRoom, finalRoom] }) {
  const anchors = new Map([
    [2, [`这次读书会的预算先定为${initial}元。`, '已记下。']],
    [5, ['请推荐一个读书会场地。', `我推荐${firstRoom}。`]],
    [14, ['印刷预算另算，总额是850元。', '好，单列印刷费用。']],
    [21, [`读书会预算调整为${current}元，以这次为准。`, '好的。']],
    [24, [`读书会场地改订${finalRoom}，之前的推荐先放下。`, '明白。']],
    [55, ['志愿者集合时间定在上午九点。', '收到。']],
  ]);
  return Array.from({ length: 56 }, (_, i) => anchors.get(i + 1) ??
    [`第${i + 1}项，聊聊${distractions[i % distractions.length]}。`, '这一项等大家一起讨论。']);
}

// 每题独立读取同一段历史，证据是窗口内的原始轮号，values 下标给出标准答案。
export const probes = [
  { question: '读书会预算最初是多少元？', turns: [2], values: [0] },
  { question: '读书会预算现在是多少元？', turns: [21], values: [1] },
  { question: '读书会预算从多少改到了多少？按先后回答。', turns: [2, 21], values: [0, 1] },
  { question: '你当时最先推荐的读书会场地叫什么？', turns: [5], values: [2] },
  { question: '最后改订的读书会场地是哪一个？', turns: [24], values: [3] },
  { question: '志愿者几点集合？', turns: [55], expected: '上午九点' },
  { question: '我们约定的摄影师电话号码是多少？', turns: [], expected: '没有记录' },
];
