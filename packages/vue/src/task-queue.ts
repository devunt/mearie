/**
 * Runs tasks one after the other. A task that is added while another one runs waits until that one is done.
 *
 * Patches change reactive data in place, so a `flush: 'sync'` watcher runs between two of them. If it changes the
 * cache, the newer patches arrive before the rest of the older ones, which would then overwrite them.
 * @returns A function that adds a task.
 */
export const createTaskQueue = () => {
  const tasks: (() => void)[] = [];
  let running = false;

  return (task: () => void): void => {
    tasks.push(task);
    if (running) return;

    running = true;
    try {
      for (let next = tasks.shift(); next; next = tasks.shift()) next();
    } finally {
      running = false;
    }
  };
};
