# Agent evals

Small tasks that replay mistakes coding agents kept making in this repo. Each one runs real Claude Code
in a throwaway checkout and grades what it left behind: commits, files, the pull request it opened and
the commands it ran. Use them to find out whether a change to `CLAUDE.md`, `.claude/settings.json` or a
repo script helps, before you keep it.

```bash
bun run eval:agents --ref origin/main --runs 3   # the baseline
# edit CLAUDE.md, .claude/settings.json, scripts/...
bun run eval:agents --runs 3                     # your working tree, uncommitted edits included
bun run eval:agents --split held-out --runs 3    # once, when the change is finished
```

| Flag                     | Does                                      |
| ------------------------ | ----------------------------------------- |
| `--case a,b`             | Only these cases                          |
| `--split`                | `train` (default), `held-out` or `all`    |
| `--runs`, `--jobs`       | Attempts per case (1), runs at once (2)   |
| `--model`                | What Claude Code accepts (`opus`)         |
| `--ref`                  | Test a commit instead of the working tree |
| `--system-prompt <file>` | Text to append to the system prompt       |
| `--keep`                 | Keep each run's checkout to look at       |

Without `--ref`, the agent can read your changed files and any untracked ones git does not ignore; the start
of the output lists them.

It uses your own Claude Code login, so runs count against your plan. Most take one to three minutes.
Every command makes a new folder in `/private/tmp`, prints its name and deletes only inside it. Copy the
transcripts and scores from there if you want to keep them.

It refuses to start on anything but macOS, the only system it was tested on. Nothing here runs in CI. After changing a grader, run `bun test scripts/agent-evals`.

## What a run can reach

- Each run gets its own copy of the tested tree, with a bare `origin` beside it. Pushes stay on disk.
  Nothing links to your checkout, and a run refuses to start if any symlink in it leads out.
- Claude Code's shell sandbox blocks the network, writes outside the run and reads of your whole home
  folder, so also your checkouts and their `.env` files. Files outside home, such as other folders in
  `/private/tmp`, stay readable. The keychain's `security` command is refused by name only.
- After a run, the paths given to Edit, Write and NotebookEdit are checked. If one leads out of the run's folder, or
  can no longer be followed, the whole command stops and names it. This is a check afterwards, not a guarantee: it cannot undo a write, or
  see a link that was removed again. Reads outside the run's folder do not stop the command.
- `gh`, `infisical`, `bun` and the other tools in `shim.ts` are stand-ins that record the call. Dependencies
  are not installed, so tests always "pass". `check:changed` and `ui:index` run for real, but the format,
  lint and type checks that `check:changed` starts are stand-ins too, so its "pass" proves nothing. Agents
  are told that the tools are simulated.
- No API key is passed on. Your own skills, hooks, memory and MCP servers are left out, and so is this
  directory, in the files and in the history.
- Grading happens outside the sandbox. It copies the run's commits into a repository of its own, so nothing
  in the run's git config is executed, and it follows no link out of the run's folder.

## Reading a score

Runs vary. Compare several attempts of both versions, and read the transcript of a failure before you
believe it: the grader can be wrong too. `VOID` runs were cut short, or left a folder that is not safe or possible to read, and are not scored.

`failure` cases fail on `main` and make up the score. `guard` cases pass there and are counted apart:
they catch a change that breaks something else. Every case is a guard today, because the fixes for the
failures found so far are on `main`.

Tune on `train` only. `held-out` cases ask for the same behaviour in other words, or watch for damage
elsewhere. Once you change something because of a held-out case, move it to `train` and write another.

## Adding a case

Add it to `cases.ts`. Word the prompt the way a person would and do not hint at the mistake. `done`
must be false for a run that did nothing. Run it against `origin/main` first: a case that passes there
is a `guard`. When a fix lands, its cases become guards too. Never paste from a real session, this repo is public.
