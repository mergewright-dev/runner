# mergewright

The open source runner of [mergewright](https://mergewright.177.153.51.176.sslip.io): it takes the
pipeline jobs the mergewright backend dispatches and runs them on your own machine, one step at a
time. Your repository is cloned, edited and pushed from your machine, with your own Git and Claude
Code credentials.

The runner only executes what the backend asks for. It does not decide the next step and it does
not hold the product's prompts or rules.

## Requirements

- Node.js 22 or newer
- `git`, the GitHub CLI (`gh`) logged in, and Claude Code logged in

## Use

```bash
npm install --global @mergewright-dev/runner
mergewright login --url <backend url> --token <runner token>
mergewright doctor
mergewright start
```

Create the runner token in the mergewright panel, under Runners. `doctor` checks the tools above,
and `start` waits for jobs.

The configuration lives in `~/.mergewright`. Set `MERGEWRIGHT_HOME` to use another folder, for
example to run more than one runner on the same machine.

## What it does on your machine

- clones the repository into `~/.mergewright/repos` and works in a git worktree per execution
- runs Claude Code headless, with the tools and the token ceiling the backend sets
- runs the checks the project defines, commits, pushes and opens a draft pull request
- masks tokens and keys in every log and result before sending them to the backend
- never force pushes and never merges

## Development

```bash
pnpm install
pnpm check
pnpm typecheck
pnpm test
pnpm build
```

This repository is a read-only mirror of the runner package of the mergewright monorepo. Issues are
welcome; pull requests are not accepted for now.

## License

MIT
