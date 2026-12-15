import { describe, expect, it } from 'vitest';
import { doctor } from '../src/cli/doctor.js';
import { nodeRequirement } from '../src/cli/version.js';
import { createPaths } from '../src/config/paths.js';
import type { Exec } from '../src/tools/exec.js';
import { tempDir } from './helpers.js';

const minimum = Number(/(\d+)/.exec(nodeRequirement)?.[1]);

const fakeExec: Exec = async () => ({ exitCode: 0, output: 'ok', timedOut: false });

const nodeLine = async (nodeVersion: string) => {
  const lines: string[] = [];
  const passed = await doctor(
    createPaths(await tempDir()),
    fakeExec,
    (line) => lines.push(line),
    nodeVersion,
  );

  return { passed, line: lines.find((line) => line.includes(' node:')) };
};

describe('doctor node check', () => {
  it('shows the version when it meets the engines range', async () => {
    const version = `${minimum}.1.0`;

    expect((await nodeLine(version)).line).toBe(`✓ node: ${version}`);
  });

  it('fails with an update hint when the version is older', async () => {
    const version = `${minimum - 1}.9.0`;
    const { passed, line } = await nodeLine(version);

    expect(passed).toBe(false);
    expect(line).toBe(`✗ node: found ${version}, update Node to ${nodeRequirement}`);
  });
});
