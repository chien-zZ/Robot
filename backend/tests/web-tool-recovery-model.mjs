import { deliveryPacket } from './review-packets.mjs';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { taskContinuationName, taskPlanName } from '../task-plan.mjs';
import { packet } from './knowledge-handoff-fixture.mjs';

export const resume = '请继续核对任务。';

export async function recoveryModel(t, pool, protocol, goal, capability, { verify, holdSummary } = {}) {
  const checked = [], syntheses = [];
  const summary = Promise.withResolvers();
  const graph = { goal, mode: 'execute', missing: [], steps: [
    { id: 'measure', goal: '读取原始值', capability, inputs: [], arguments: {}, dependsOn: [], criterion: '获得原始值' },
    ...(verify ? [{
      id: 'check', goal: '核对读数', capability: 'verify_observation', inputs: [], dependsOn: ['measure'],
      arguments: { value: { source: 'result', ref: 'measure', path: ['value'] } }, criterion: '报告核对值',
    }] : []),
  ] };
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.url, protocol === 'chat' ? '/chat/completions' : '/responses');
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)).toString());
      const input = (body.messages ?? body.input).at(-1).content;
      const tools = (body.tools ?? []).map(item => (item.function ?? item).name);
      const emit = (text, calls = []) => packet(protocol, text, calls, { stream: body.stream === true });
      const choose = (name, args) => emit('', [{ id: 'fixture-choice', name, args: JSON.stringify(args) }]);
      let result;
      if (input === goal) {
        assert.ok(tools.includes(capability));
        result = choose(taskPlanName, graph);
      } else if (input === resume) {
        assert.ok(tools.includes(taskContinuationName));
        const { rows: [task] } = await pool.query('SELECT id FROM web_tasks WHERE goal=$1', [goal]);
        result = choose(taskContinuationName, { id: task.id, action: 'resume', reference: '核对', values: [] });
      } else {
        const material = JSON.parse(input);
        if (material.executionRequest) result = emit('EXECUTE');
        else if (material.draft) {
          checked.push(material.draft);
          result = emit(deliveryPacket(material));
        } else {
          assert.equal(material.originalTask, goal);
          const [read, confirmation] = material.taskExecution;
          syntheses.push(material.taskExecution);
          if (holdSummary) await summary.promise;
          assert.equal(read.status, 'completed');
          const answer = capability === 'get_current_time' ? `核对时间为 ${read.data.dateTime}。`
            : capability === 'consult_knowledge' ? '值班手册登记容量为 17。[S1]'
              : `读数为 ${read.data.value}。${confirmation?.data?.confirmed ? ' 核对通过。' : ''}`;
          result = emit(answer);
        }
      }
      response.writeHead(result.status, Object.fromEntries(result.headers));
      response.end(Buffer.from(await result.arrayBuffer()));
    } catch (error) {
      t.diagnostic(error.stack);
      response.writeHead(500).end();
    }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { summary.resolve(); server.closeAllConnections(); server.close(); });
  return { base: `http://127.0.0.1:${server.address().port}`, syntheses, checked, releaseSummary: summary.resolve };
}
