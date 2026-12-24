import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { exec } from '../src/tools/exec.js';
import { handleStopSignals } from '../src/worker/signals.js';

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
};

describe('handleStopSignals', () => {
  it.each([
    [
      'SIGINT',
    ],
    [
      'SIGTERM',
    ],
    [
      'SIGHUP',
    ],
  ])('treats %s as the first stop and the next one as the kill', (signal) => {
    const target = new EventEmitter();
    const stop = new AbortController();
    const kill = new AbortController();
    const printed: string[] = [];
    handleStopSignals(target, stop, kill, (line) => printed.push(line));

    target.emit(signal);
    expect([
      stop.signal.aborted,
      kill.signal.aborted,
    ]).toEqual([
      true,
      false,
    ]);

    target.emit(signal);
    expect([
      stop.signal.aborted,
      kill.signal.aborted,
    ]).toEqual([
      true,
      true,
    ]);
    expect(printed).toHaveLength(2);
  });

  it('mixes the signals: SIGTERM after Ctrl+C kills the job and the groups still running', async () => {
    const target = new EventEmitter();
    const stop = new AbortController();
    const kill = new AbortController();
    handleStopSignals(target, stop, kill, () => {});
    const pids: number[] = [];
    // `sleep` ignores nothing, but the group is only reachable through the registry here: no signal is passed to exec.
    const running = exec(
      'sh',
      [
        '-c',
        'sleep 30 & echo $! ; wait',
      ],
      {
        onLine: (line) => pids.push(Number(line)),
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 400));
    const child = pids[0] as number;
    expect(alive(child)).toBe(true);

    target.emit('SIGINT');
    expect(alive(child)).toBe(true);
    target.emit('SIGTERM');
    await running;

    expect(kill.signal.aborted).toBe(true);
    expect(alive(child)).toBe(false);
  });

  it('removes its handlers', () => {
    const target = new EventEmitter();
    const off = handleStopSignals(target, new AbortController(), new AbortController(), () => {});
    off();

    expect(target.listenerCount('SIGINT')).toBe(0);
  });
});
