import assert from 'node:assert/strict';
import { spawn as spawnPython } from 'node:child_process';

export const workerIsolationMarker = 'normal-console: Python travel imports blocked';

const bootstrap = `
import importlib
import runpy
import sys

for name in ("travel_approval", "travel_review", "travel_revision", "travel_ticket", "travel_worker"):
    module = "myproject_kb." + name
    assert module not in sys.modules, module
    sys.modules[module] = None
    try:
        importlib.import_module(module)
    except ModuleNotFoundError as error:
        if error.name != module:
            raise
    else:
        raise AssertionError("Travel import unexpectedly succeeded: " + module)

print(${JSON.stringify(workerIsolationMarker)}, file=sys.stderr, flush=True)
runpy.run_module("myproject_kb.internal_request", run_name="__main__", alter_sys=True)
`;

export function spawn(python, args, options) {
  assert.deepEqual(args, ['-m', 'myproject_kb.internal_request']);
  // Run the denial inside the worker even when the interpreter ignores PYTHONPATH.
  return spawnPython(python, ['-B', '-c', bootstrap], { ...options, stdio: [...options.stdio.slice(0, 2), 'inherit'] });
}
