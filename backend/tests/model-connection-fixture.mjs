export function modelConnections() {
  const connected = [];
  let started = 0, observed = 0;
  const at = index => connected[index] ??= Promise.withResolvers();
  return {
    next: () => at(observed++).promise,
    observe(answer) {
      return (settings, text, history, instructions, options) => {
        if (!options?.turn || options.purpose) return answer(settings, text, history, instructions, options);
        const { resolve } = at(started++);
        // Pinning confirms the backend consumed upstream output, even when the client sees only progress.
        const modelSession = new Proxy(options.modelSession, {
          set(target, key, value) {
            const written = Reflect.set(target, key, value);
            if (key === 'pinned' && value) resolve();
            return written;
          },
        });
        return answer(settings, text, history, instructions, { ...options, modelSession });
      };
    },
  };
}
