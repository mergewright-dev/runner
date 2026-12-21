# mergewright

The open source runner of mergewright: it takes the
pipeline jobs the mergewright backend dispatches and runs them on your own machine, one step at a
time. Your repository is cloned, edited and pushed from your machine, with your own Git and Claude
Code credentials.

The runner only executes what the backend asks for. It does not decide the next step and it does
not hold the product's prompts or rules.

## Requirements

- Node.js 22 or newer
- `git`, the GitHub CLI (`gh`) logged in, and Claude Code logged in
- macOS or Linux. macOS and Linux are supported; Windows is experimental and untested (`doctor` warns about it)

## Use

```bash
npm install --global @mergewright-dev/runner
echo "<runner token>" | mergewright login --url https://<your mergewright backend> --token-stdin
mergewright doctor
mergewright start
```

Create the runner token in the mergewright panel, under Runners. `login` also reads the token from
the `MERGEWRIGHT_TOKEN` variable; `--token <token>` works too, but stays in your shell history and
in `ps`. `login` checks the token with the backend before saving it and refuses a revoked one. The
backend URL must use https (http only for localhost). `doctor` checks the tools above, your git
identity (`user.name` and `user.email`), that the backend is reachable and accepts the token, and
that Claude Code is logged in; `start` waits for jobs.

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
