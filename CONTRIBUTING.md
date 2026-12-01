# Contributing to Software Factory

Thank you for your interest in contributing! Bug reports, fixes and new ideas are all welcome.

## Before You Start

- Search existing issues and pull requests to see if someone is already on it
- For a large change, open an issue first so we can agree on the shape
- Make sure you can build and run it locally (see below)

## Getting Set Up

You need Node 22 or newer and git.

```bash
git clone https://github.com/composio-community/software-factory.git
cd software-factory
npm install
npm run typecheck
npm run dev -- --help   # run the CLI from source
```

To try a change, copy `.env.example` to `.env`, set up an agent backend, and run `npm run dev -- solve <owner/repo> --issue <n>`.

## Project Structure

| Path | What lives there |
| --- | --- |
| `src/cli.ts` | Every command and its flags. It calls into the folders below. |
| `src/onboard/` | Works out a repo's install, test and typecheck commands and proves them. |
| `src/benchmark/` | Mines cases from git history (`miner.ts`), runs and grades them (`runner.ts`), finds the issue a commit closed (`issue-source.ts`). |
| `src/solve/` | Works one open issue (`solve.ts`), checks a change in a clean checkout (`verify.ts`), checks open pull requests (`existing-prs.ts`), raises a draft pull request (`open-pr.ts`). |
| `src/watch/` | Runs `solve` on new labelled issues. |
| `src/github/` | GitHub access through Composio, with the public API as fallback. |
| `src/harness/` | The agent backends. `types.ts` is the interface, with `agy.ts` and `openrouter.ts` behind it. |
| `src/evolve/` | The experimental `evolve` and `learn` commands. |
| `src/utils/git.ts` | Clean checkouts, diffs, patches, and running commands with secrets removed. |

## Change Requirements

All changes should:

1. **Be checked on a real repo** - Most of this project is about saying "pass" or "fail" correctly, so try a change to a verdict or to what gets graded on a real issue and say what you ran
2. **Keep verdicts honest** - If a change could let a wrong fix count as `verified`, or a case count as passed, say so in the pull request
3. **Say what it costs** - If it adds a model call or a test run, mention the extra money or time
4. **Use plain words** - Messages the user sees should say what happened in everyday language
5. **Keep keys private** - Anything that runs a repo's code or an agent's command must go through the helpers that remove secrets from the environment

## Adding an Agent Backend

Implement `AgentHarness` from `src/harness/types.ts` (two methods: `checkHealth` and `run`) and return it from `resolveBackend` in `src/harness/resolve.ts`. The benchmark and `solve` only talk to that interface.

## Pull Request Process

1. Fork the repository
2. Create a branch for your change
3. Make the change and try it on a real repo
4. Run `npm run typecheck`
5. Submit a pull request

## Pull Request Guidelines

- Keep pull requests focused on one change
- Say what changed and why, and link the issue if there is one
- Say how you checked it
- If a tool wrote part of it, say which part. That is welcome here, as long as you have read and run what you send

## Code of Conduct

By participating in this project, you agree to:

- Be respectful and inclusive
- Assume good intent and keep criticism about the work
- Help others learn

## Questions?

Open an issue, or join the [Composio Discord](https://discord.com/invite/composio).
