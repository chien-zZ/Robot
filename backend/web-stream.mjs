import { attachUpstreamStream, safetyNotice } from './model-adapter.mjs';
import { problem } from './http-errors.mjs';

export { safetyNotice };

export function vetoWebReply(turn) {
  turn?.block?.();
  throw problem(422, safetyNotice);
}

// Only answer generation gets this adapter; audit verdicts and tool arguments are never body events.
export function upstreamStream(response, path, turn, options = {}) {
  return attachUpstreamStream(response, path, turn, options);
}

function frame(res, type, data) {
  res.write(JSON.stringify({ type, ...data }) + '\n');
}

export function jobSubscribers(logDisconnect) {
  function disconnect(job) {
    if (job.transportDisconnected) return;
    job.transportDisconnected = true;
    if (job.traceId !== undefined) logDisconnect(job);
  }

  async function checkSubscribers(job) {
    await Promise.all([...job.subscribers].map(async subscriber => {
      try { await subscriber.viewer?.check?.(); }
      catch { if (!subscriber.accountRevoked) subscriber.detach(true); }
    }));
  }

  function emit(job, type, data) {
    for (const subscriber of job.subscribers) {
      // A revoked account may receive only the terminal authentication error, with the job's actual failure status.
      if (subscriber.accountRevoked) {
        if (type === 'error' || type === 'done') {
          const { res, viewer } = subscriber;
          if (!res.destroyed && !res.writableEnded) frame(res, 'error', { message: viewer.failure().message, status: data.status });
          subscriber.detach(false);
        }
        continue;
      }
      if (subscriber.viewer && !subscriber.viewer.live()) continue;
      if (type === 'progress' && !subscriber.progress) continue;
      if ((type === 'step' || type === 'delta') && subscriber.progress) continue;
      if (!subscriber.res.destroyed && (!subscriber.resuming || ['done', 'error', 'replace', 'progress'].includes(type))) {
        frame(subscriber.res, type, data);
      }
    }
  }

  function attach(job, res, resuming, viewer, progress) {
    viewer?.assertLive();
    if (res.destroyed) {
      disconnect(job);
      return Promise.resolve();
    }
    return new Promise(resolve => {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'X-Accel-Buffering': 'no' });
      const subscriber = { res, resuming, viewer, detach, progress };
      function detach(interrupted) {
        if (!job.subscribers.delete(subscriber)) return;
        res.off('close', close);
        unobserve?.();
        if (interrupted) disconnect(job);
        if (!res.destroyed) res.end();
        resolve();
      }
      const close = () => detach(true);
      let unobserve;
      res.once('close', close);
      job.subscribers.add(subscriber);
      unobserve = viewer?.observe(reason => {
        if (reason === 'account_revoked') {
          subscriber.accountRevoked = true;
          return;
        }
        if (viewer.temporary && !res.destroyed && !res.writableEnded) {
          const error = viewer.failure();
          frame(res, 'error', { message: error.message, code: error.details.code });
        }
        close();
      });
      if (!job.subscribers.has(subscriber)) return;
      frame(res, 'start', { id: job.request.id, threadId: job.threadId });
      if (progress) for (const step of job.progress.current) frame(res, 'progress', { attempt: job.request.attempt, step });
    });
  }

  function endSubscribers(job) {
    for (const subscriber of job.subscribers) subscriber.detach(false);
  }

  return { attach, emit, endSubscribers, checkSubscribers };
}
