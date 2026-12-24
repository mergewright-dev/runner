import { killActiveGroups } from '../tools/exec.js';

/** What stops the runner: Ctrl+C, `docker stop` or systemd, and the terminal closing. */
const STOP_SIGNALS = [
  'SIGINT',
  'SIGTERM',
  'SIGHUP',
] as const;

type Target = Pick<NodeJS.EventEmitter, 'on' | 'off'>;

/**
 * The first stop signal asks the loop to finish the current job and leave; the next one kills the
 * job and every process group still running. Returns what removes the handlers.
 */
export const handleStopSignals = (
  target: Target,
  stop: AbortController,
  kill: AbortController,
  print: (line: string) => void,
): (() => void) => {
  const onSignal = () => {
    if (stop.signal.aborted) {
      print('\nkilling the current job');
      kill.abort();
      killActiveGroups('SIGTERM');

      return;
    }
    print('\nfinishing the current job, then stopping (stop again to kill it)');
    stop.abort();
  };
  for (const signal of STOP_SIGNALS) {
    target.on(signal, onSignal);
  }

  return () => {
    for (const signal of STOP_SIGNALS) {
      target.off(signal, onSignal);
    }
  };
};
