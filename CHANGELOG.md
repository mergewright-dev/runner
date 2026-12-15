# @mergewright-dev/runner

## 0.2.0

### Minor Changes

- deccb46: Novo job `sync`: traz a branch base para o branch da execução com `git merge`, sem agente e sem push, e devolve `up_to_date`, `merged` ou `conflict`.

## 0.1.1

### Patch Changes

- 11b0ace: The runner is published to npm as `@mergewright-dev/runner`, built and released from its public repository with provenance.

## 0.1.0

### Minor Changes

- f03f9f1: First runner: `login`, `doctor` and `start`, with the prepare, agent, checks and publish jobs.
- 0484b45: The publish job reports a commit refused by a repository hook as `commit_rejected`, with the hook output, and reads an agent answer whose JSON holds code fences.
- 1c441a1: The publish job writes the given `files` into the worktree before the commit.

### Patch Changes

- d8f9b2c: The agent job passes `--tools` with the allowed tools, so the agent no longer sees the other built-in tools.
