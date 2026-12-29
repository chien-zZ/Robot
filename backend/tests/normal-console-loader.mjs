import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const source = new URL('../', import.meta.url);
const isolated = pathToFileURL(join(process.cwd(), 'backend') + sep);
const entry = new URL('console.mjs', isolated).href;
const knowledgeRuntime = new URL('knowledge-runtime.mjs', isolated).href;
const workerLauncher = new URL('./normal-console-worker-launch.mjs', import.meta.url).href;
const modules = new Map(['console.mjs', 'console-settings.mjs', 'knowledge-runtime.mjs'].map(name => [
  new URL(name, isolated).href, new URL(name, source),
]));
const travelExecution = /\/(?:travel-(?:attempt-budget|bindings|checkpoint|plan|planner|resume|targets)|web-(?:intent|travel))\.mjs$/u;

// Only modules that locate fixture settings, the database name, or Python need a temporary module URL.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === entry) return { url: entry, shortCircuit: true };
    if (context.parentURL === knowledgeRuntime && specifier === 'node:child_process') {
      return { url: workerLauncher, shortCircuit: true };
    }
    const original = modules.get(context.parentURL);
    if (!original) return next(specifier, context);
    if (specifier.startsWith('./')) {
      const url = new URL(specifier, isolated).href;
      if (modules.has(url)) return { url, shortCircuit: true };
      if (specifier === './console-db/database-name.json') return next(specifier, context);
    }
    return next(specifier, { ...context, parentURL: original.href });
  },
  load(url, context, next) {
    if (travelExecution.test(url)) throw Object.assign(Error(`Travel execution module unavailable: ${url}`), { code: 'ERR_MODULE_NOT_FOUND' });
    const original = modules.get(url);
    if (!original) return next(url, context);
    return { format: 'module', source: readFileSync(original), shortCircuit: true };
  },
});
