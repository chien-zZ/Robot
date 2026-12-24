const metadataLimit = 64 * 1024;
const responseLimit = 32 * 1024 * 1024;
const restartDelayMs = 1000;
const stableOwnerMs = 10000;

function writeFrame(pipe, metadata, body = Buffer.alloc(0)) {
  const header = Buffer.from(JSON.stringify(metadata));
  if (header.length > metadataLimit) throw Error('Knowledge request metadata too large');
  const sizes = Buffer.alloc(8);
  sizes.writeUInt32BE(header.length);
  sizes.writeUInt32BE(body.length, 4);
  pipe.write(sizes);
  pipe.write(header);
  pipe.write(body);
}

function readFrames(pipe, receive, fail) {
  let sizes;
  pipe.once('end', () => fail(Error('Knowledge worker stdout ended')));
  pipe.on('readable', () => {
    try {
      sizes ??= pipe.read(8) ?? undefined;
      if (!sizes) return;
      if (sizes.length !== 8) throw Error('Invalid knowledge frame prefix');
      const headerSize = sizes.readUInt32BE();
      const size = headerSize + sizes.readUInt32BE(4);
      if (!headerSize || headerSize > metadataLimit || size > responseLimit) throw Error('Invalid knowledge frame size');
      const frame = pipe.read(size);
      if (!frame) return;
      if (frame.length !== size || pipe.readableLength) throw Error('Invalid knowledge frame boundary');
      sizes = undefined;
      receive(JSON.parse(frame.subarray(0, headerSize)), frame.subarray(headerSize));
    } catch (error) {
      fail(error);
    }
  });
}

function openWorker(child, readinessMs, onReady, onClose) {
  const ready = Promise.withResolvers();
  const closed = Promise.withResolvers();
  ready.promise.catch(() => {});
  const worker = { child, ready: false, claimed: false, retired: false, startup: ready.promise, closed: closed.promise };
  let active;
  let sequence = 0;
  const retire = (error, force = true) => {
    if (worker.retired) return;
    worker.retired = true;
    clearTimeout(timer);
    ready.reject(error);
    active?.reject(error);
    if (force) child.kill('SIGKILL');
    child.stdin.end();
  };
  const timer = setTimeout(() => retire(Error('Knowledge worker readiness timed out')), readinessMs);
  readFrames(child.stdout, (header, body) => {
    if (!worker.ready && header.ready === true && !body.length) {
      worker.ready = true;
      clearTimeout(timer);
      onReady();
      ready.resolve();
      return;
    }
    if (!active || header.id !== sequence || !Number.isInteger(header.status) || header.status < 200 || header.status > 599 ||
        !header.headers || Array.isArray(header.headers) || typeof header.headers !== 'object' ||
        Object.values(header.headers).some(value => typeof value !== 'string')) throw Error('Invalid knowledge response');
    active.resolve({ status: header.status, headers: header.headers, body });
    active = undefined;
  }, retire);
  child.on('error', retire);
  child.stdin.on('error', retire);
  child.stdout.on('error', retire);
  child.once('exit', () => retire(Error('Knowledge worker exited')));
  child.once('close', () => {
    retire(Error('Knowledge worker closed'));
    onClose();
    closed.resolve();
  });
  worker.promote = () => writeFrame(child.stdin, { cleanup: true });
  worker.run = async (request, body, signal) => {
    const abort = () => retire(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    try {
      await ready.promise;
      signal.throwIfAborted();
      if (worker.retired) throw Error('Knowledge worker is unavailable');
      writeFrame(child.stdin, { ...request, id: ++sequence }, Buffer.isBuffer(body) ? body : Buffer.from(body));
      active = Promise.withResolvers();
      return await active.promise;
    } finally {
      signal.removeEventListener('abort', abort);
      active = undefined;
      worker.claimed = false;
    }
  };
  worker.retire = retire;
  return worker;
}

export function knowledgeWorkers(launch, capacity, readinessMs = 10000) {
  const workers = new Set();
  let owner;
  let ownerSince = 0;
  let restoreOwner = false;
  let restart;
  let stopping = false;
  let retryAfter = 0;

  function elect() {
    if (stopping || owner) return;
    owner = [...workers].find(worker => worker.ready && !worker.retired);
    if (owner) {
      ownerSince = performance.now();
      restoreOwner = false;
      owner.promote();
    } else if (restoreOwner && !restart && !workers.size) {
      restart = setTimeout(() => {
        restart = undefined;
        restoreOwner = false;
        try { start(true); } catch { /* A later request can start a worker. */ }
      }, Math.ceil(Math.max(restartDelayMs, retryAfter - performance.now())));
    }
  }

  function start(replacement = false) {
    if (stopping || workers.size >= capacity || performance.now() < retryAfter) throw Error('Knowledge worker is unavailable');
    const worker = openWorker(launch(), readinessMs, elect, () => {
      workers.delete(worker);
      if (!worker.ready) retryAfter = performance.now() + restartDelayMs;
      if (owner === worker) {
        // A replacement that fails before settling spends this outage's automatic retry.
        restoreOwner = !replacement || performance.now() - ownerSince >= stableOwnerMs;
        owner = undefined;
      }
      elect();
    });
    clearTimeout(restart);
    restart = undefined;
    workers.add(worker);
    return worker;
  }

  function stop() {
    stopping = true;
    clearTimeout(restart);
  }

  function kill() {
    stop();
    for (const { child } of workers) child.kill('SIGKILL');
  }

  return {
    async prewarm() {
      if (!stopping) await ([...workers][0] ?? start()).startup;
    },
    async invoke(request, body, signal) {
      signal.throwIfAborted();
      const idle = [...workers].filter(worker => !worker.claimed && !worker.retired);
      const worker = idle.find(worker => worker.ready) ?? idle[0] ?? start();
      worker.claimed = true;
      return worker.run(request, body, signal);
    },
    async close() {
      stop();
      const owned = [...workers];
      for (const worker of owned) worker.retire(Error('Knowledge runtime is shutting down'), false);
      const timer = setTimeout(kill, 1500);
      try {
        await Promise.all(owned.map(worker => worker.closed));
      } finally {
        clearTimeout(timer);
      }
    },
    kill,
  };
}
