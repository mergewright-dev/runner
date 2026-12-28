# @mergewright-dev/runner

## 0.14.0

### Minor Changes

- 94e938c: O `publish` recusado pelo repositório diz em `output.hook` qual hook recusou o commit, para a esteira devolver à implementação o que o `pre-commit` reprova.

## 0.13.3

### Patch Changes

- 4e64ef0: Treat `.env.example` and the like as templates: they can be deleted like any allowed file, and a secret added to one is never committed.

## 0.13.2

### Patch Changes

- 2ae1516: Reformat the source, with no change in behavior.

## 0.13.1

### Patch Changes

- bef27d2: Keep the last 200,000 characters of the output of a check that fails, instead of 20,000, so the backend can find in it the name, the assertion and the file of each failure.

## 0.13.0

### Minor Changes

- a20ec7f: Let the agent delete and rename files. The `agent` job accepts `delete_allow`: the runner removes the files the agent lists in `delete`, after checking each path (inside the worktree, no symlinks on the way, not `.git`, `.husky`, `.githooks` or a secret file, covered by the list, regular file only). A refused path fails the job with `scope_violation` and nothing is deleted.

## 0.12.1

### Patch Changes

- c464dd2: Fix the agent being denied its own worktree: the permission rules denied all of `~/.mergewright`, where the worktrees live. They now deny only the config and the lock of the runner home.

## 0.12.0

### Minor Changes

- c37a605: Apply the allow list of the project to the agent job. The `agent` job accepts `allow` (globs relative to the repository): the agent can edit only what they cover, and a change outside them fails the job with `scope_violation` and the paths in `output.paths`. With or without a list, the `.git` folder and anything outside the repository (including symlinks that leave it) are off limits.

## 0.11.1

### Patch Changes

- d6635ca: `doctor` now warns on Windows that it is experimental and untested (macOS and Linux are supported). The warning does not fail the check.

  The startup cleanup now also removes the worktrees of cancelled executions, and the ones of failed executions after 7 days; the backend decides which.

## 0.11.0

### Minor Changes

- 9560bc4: Harden the runner after a security and reliability review.

  - The agent only gets `Read`, `Grep`, `Glob`, `Edit` and `Write`; any other tool fails the job. Checks run with a reduced environment: add variable names to `MERGEWRIGHT_CHECKS_ENV` when a check needs them.
  - More credential folders are denied to the agent, secrets are masked in logs and check output, and `publish` refuses new `.env` files and known tokens or keys.
  - The agent has a 60 minute limit (`MERGEWRIGHT_AGENT_TIMEOUT_MINUTES`), `SIGINT`, `SIGTERM` and `SIGHUP` stop the whole process group, and a 401 on the heartbeat stops the job.
  - A job with a hostile type, or with a branch equal to the base branch, no longer crashes the loop or reaches the base branch.
  - `login` accepts the token through `--token-stdin` or `MERGEWRIGHT_TOKEN`, validates it against the backend and requires https. `doctor` also checks the git identity, `claude auth status` and the backend.

## 0.10.1

### Patch Changes

- 0b7575f: Keep running when the backend refuses a job result with an unexpected 4xx: print the response body, mark the job as failed and move on to the next job instead of exiting.

## 0.10.0

### Minor Changes

- 8a5b5a8: The `checks` job runs the project's format commands before the checks and returns the files they changed and the new diff.

## 0.9.0

### Minor Changes

- 0ddc921: `mergewright start` refuses a second process in the same folder and sends an instance id to the backend, so two processes of one runner never drive the same job.

## 0.8.0

### Minor Changes

- aa157ac: Return the tools each agent call used and their errors in the agent job result

### Patch Changes

- d2f6dc2: Poll for the next job faster right after delivering a result; the idle polling interval is unchanged

## 0.7.1

### Patch Changes

- 7af3a0b: Show the short network cause when the backend is unreachable and log when the connection is back
- c150c28: Keep running through a backend deploy by retrying a 404 for up to 5 minutes, clean the merge and the loose files an interrupted job left before `prepare` and `sync`, and wait for the processes of a job the backend took back before asking for the next one

## 0.7.0

### Minor Changes

- ccbec04: The `start` command removes the worktrees of the executions the backend reports as finished before it starts the loop.

## 0.6.0

### Minor Changes

- e04ca28: Report the Claude usage (5 hour and 7 day windows) to the backend so it can hold new executions near the limit.

## 0.5.0

### Minor Changes

- 42d77c6: Add the `mergewright logout` command, which deletes the local config.

### Patch Changes

- b85af35: The doctor command checks the Node version against the runner's engines range.
- 364eaf7: Keep the running job alive on the first Ctrl+C, stop retrying 4xx answers, send logs in batches the backend accepts and return the whole diff of an agent job.

## 0.4.0

### Minor Changes

- 440a6eb: The `conclude` mode of the `sync` job takes three lists from the backend: `conflicted`, `allowed` and `renames`.

  - The files in conflict come from `conflicted`, not from the git index, which may no longer hold them after the agent ran. A file in conflict is never reported as `touched`, and a leftover marker in it is always found.
  - A new or changed file outside the conflict is accepted when it matches a glob of `allowed`, and goes into the merge commit. Any other file is still refused.
  - Each rename between allowed paths is applied: the old file is removed when the new one exists, or moved when it does not.
  - Listing the changed files no longer touches the git index, and the `agent` job leaves the index alone while a merge is open.

## 0.3.0

### Minor Changes

- a139abc: The agent log shows the target of each tool call (path relative to the worktree, `Grep` pattern), one line per `tool_use`, and never any file content.
- d07ac89: The `sync` job gets two modes for resolving a merge conflict: `keep_conflicts` leaves the merge open with the markers in the files and returns them with their hunks, and `conclude` refuses leftover markers, commits the merge and returns the diff of what the branch changed.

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
