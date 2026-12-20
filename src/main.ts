import { Command } from 'commander';
import { doctor } from './cli/doctor.js';
import { login } from './cli/login.js';
import { logout } from './cli/logout.js';
import { start } from './cli/start.js';
import { version } from './cli/version.js';
import { createPaths } from './config/paths.js';
import { exec } from './tools/exec.js';

const paths = createPaths();
const program = new Command()
  .name('mergewright')
  .description('Runs the mergewright pipeline jobs on this machine')
  .version(version);

program
  .command('login')
  .description(
    'Save the backend URL and the runner token (from --token-stdin, MERGEWRIGHT_TOKEN or --token)',
  )
  .requiredOption('--url <url>', 'backend URL')
  .option('--token-stdin', 'read the runner token from stdin (keeps it out of the shell history)')
  .option(
    '--token <token>',
    'runner token (stays in the shell history and `ps`; prefer the others)',
  )
  .action((options: { url: string; token?: string; tokenStdin?: boolean }) =>
    login(paths, options),
  );

program
  .command('logout')
  .description('Delete the saved backend URL and runner token')
  .action(() => logout(paths));

program
  .command('doctor')
  .description('Check the config and the tools the runner needs')
  .action(async () => {
    process.exitCode = (await doctor(paths, exec)) ? 0 : 1;
  });

program
  .command('start')
  .description('Ask the backend for jobs and run them until Ctrl+C')
  .action(() => start(paths));

program.parseAsync().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
