<h1 align="center">Software Factory</h1>

<p align="center">
<a href="https://composio.dev">
  <img width="1280" height="640" alt="Composio banner" src="https://github.com/user-attachments/assets/e91255af-e4ba-4d71-b1a8-bd081e8a234a">
</a>
</p>

<p align="center">
  <a href="https://makeapullrequest.com">
    <img src="https://img.shields.io/badge/PRs-welcome-brightgreen.svg?style=flat-square" alt="PRs Welcome" />
  </a>
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square" alt="License: MIT" />
  </a>
</p>
<div>
<p align="center">
  <a href="https://twitter.com/composio">
    <img src="https://img.shields.io/badge/Follow on X-000000?style=for-the-badge&logo=x&logoColor=white" alt="Follow on X" />
  </a>
  <a href="https://www.linkedin.com/company/composiohq/">
    <img src="https://img.shields.io/badge/Follow on LinkedIn-0077B5?style=for-the-badge&logo=linkedin&logoColor=white" alt="Follow on LinkedIn" />
  </a>
  <a href="https://discord.com/invite/composio">
    <img src="https://img.shields.io/badge/Join our Discord-5865F2?style=for-the-badge&logo=discord&logoColor=white" alt="Join our Discord" />
  </a>
  </p>
</div>

Point Software Factory at any GitHub repo and it works out how to build and test that repo on its own. From there it can work a new issue into a checked patch and a draft pull request, watch a repo and do that for every new issue, and benchmark an AI coding agent on the repo's own past issues, graded by the tests the maintainers wrote.

---

## Quickstart

### 1. Install

You need Node 22 or newer, git, and whatever the target repo needs to run its tests (Go, uv, npm and so on).

```bash
git clone https://github.com/composio-community/software-factory.git
cd software-factory
npm install
npm run build
npm link    # makes the `software-factory` command available everywhere
```

### 2. Set Up

```bash
software-factory doctor
```

`doctor` checks everything a run needs and, if something is missing, tells you the one step that fixes it. There is nothing to configure first:

- **The agent runs through the [Antigravity CLI](https://antigravity.google/docs/getting-started/) (`agy`).** Install it and sign in once.
- **The model is picked for you.** Gemini 4 Neon is used when your sign-in offers it, and Gemini 4 Hydrogen otherwise. Neon comes with paid Google AI Pro, Ultra and Enterprise sign-ins, and a `GEMINI_API_KEY` in `.env` makes it available on any other.
- **No `agy`? Use [OpenRouter](https://openrouter.ai).** Put `OPENROUTER_API_KEY` in `.env` and it is used on its own whenever `agy` is not available.

To change any of this, copy `.env.example` to `.env` and edit it.

### 3. Run It

```bash
software-factory solve samber/lo --issue <number>    # work one open issue
software-factory run samber/lo --issues-only         # benchmark on the repo's past issues
```

Every command accepts a GitHub `owner/repo`, a git URL, or a path to a local clone.

---

## Contents

- [What Is Software Factory?](#what-is-software-factory)
- [What It Does](#what-it-does)
  - [Work a New Issue](#work-a-new-issue)
  - [Work Issues as They Arrive](#work-issues-as-they-arrive)
  - [Benchmark an Agent on a Repo's History](#benchmark-an-agent-on-a-repos-history)
- [Getting Started](#getting-started)
  - [Commands](#commands)
  - [Settings](#settings)
  - [GitHub Access](#github-access)
- [How It Checks Its Work](#how-it-checks-its-work)
- [Limits](#limits)
- [Contributing](#contributing)
- [Resources](#resources)
- [License](#license)

## What Is Software Factory?

Software Factory is a command-line tool that takes a repo it has never seen and gets it ready for an AI coding agent. It reads the manifests, CI workflows and contributor docs, works out the install, test and typecheck commands, and proves they run in a clean copy of the repo. It also writes down the repo's conventions so the agent follows them.

Once a repo is onboarded, the agent can be pointed at real work. Every result is checked by running the repo's own tests in a fresh checkout, so each verdict comes from the tests.

Nothing is pushed or posted on its own. Fixes are saved as a patch with a draft description, and a pull request is opened only when you say yes.

## What It Does

### Work a New Issue

```bash
software-factory solve tj/commander.js --issue 2651
```

`solve` reads the issue, lets the agent write a fix with a regression test in a clean copy of the repo, and then checks the result. It ends with one of five verdicts:

| Verdict | Meaning |
| --- | --- |
| `verified` | The repo's checks pass with the change, and the added tests do not pass without it. |
| `unproven` | The repo's checks pass, but no added test shows the problem existed. |
| `failed` | The repo's checks do not pass with the change, or the agent changed nothing. |
| `blocked` | The repo's tests were already failing, or its dependencies would not install. |
| `covered` | Someone's open pull request already fixes it, so no fix was written. |

The result is saved under `.factory/solutions/` as `fix.patch`, a draft `PR_BODY.md` and `report.json`.

- **Open pull requests come first.** Before writing anything, `solve` finds open pull requests that refer to the issue and runs the three newest through the same checks. If one already holds up, it stops with `covered` and names it. If none does, the agent is told how each one fell short. `--skip-open-prs` turns this off.
- **Repos with no tests still work.** The agent can set up a first test and say how to run it, and that command is run on both the fixed and the unfixed code.
- **It asks before raising a pull request.** After a `verified` fix it shows the title, branch and files, and opens a draft pull request from your account only on a `y`. To raise a saved fix later, run `software-factory pr <repo> --issue <number>`.
- **It can keep the issue posted.** With `--comment` it leaves one comment on the issue and edits it as things move: "looking into this", then the result, then a link to the draft pull request, or a pointer to the open pull request that already fixes it. Without the flag it never comments.

### Work Issues as They Arrive

```bash
software-factory watch tj/commander.js
```

`watch` waits for new issues and runs `solve` on each one, one at a time. Each issue ends as a saved patch and draft, and you raise the ones you want with `software-factory pr`.

- **It works every new issue by default,** so it runs on any repo, with or without labels.
- **Add `--label <name>` to pick and choose.** Only issues that carry that label are worked. Labels can only be applied by people with triage rights on the repo, so this also decides who can start a run.
- **It stops after 5 issues** unless you change `--limit`.
- **Add `--comment` to answer on each issue.** Every issue it works gets one comment that is updated with the result.
- **Nothing is installed on the repo's side.** It uses a [Composio](https://composio.dev) trigger that checks GitHub every couple of minutes, and the trigger is removed when `watch` stops.

### Benchmark an Agent on a Repo's History

```bash
software-factory run pallets/click --issues-only
```

`run` turns issues the repo fixed in the past into test cases and grades the agent on them:

1. **Onboard.** Work out and prove the repo's install and test commands.
2. **Mine.** Walk recent commits that changed both code and tests, and keep the ones that make fair cases.
3. **Benchmark.** Give the agent the repo as it was before each fix, with the task text. Its code changes are copied into a new checkout, the maintainers' held-back tests are added, and they either pass or they do not.

The scorecard leads with **Tests passed**, the count of cases where the maintainers' tests pass. A model's opinion of each fix is shown separately.

## Getting Started

### Commands

| Command | What it does |
| --- | --- |
| `software-factory solve <repo> --issue <n>` | Work one open issue into a checked patch, then ask whether to raise it. |
| `software-factory pr <repo> --issue <n>` | Raise a saved fix as a draft pull request, after asking you. |
| `software-factory watch <repo>` | Work each new issue as it arrives. `--label` narrows it to issues with that label. |
| `software-factory run <repo>` | Onboard, mine and benchmark in one go. `--fresh` starts over. |
| `software-factory connect` | Connect your GitHub account through Composio. |
| `software-factory doctor` | Check the agent backend, the model, and how GitHub is reached. |
| `software-factory onboard <repo>` | Onboard and mine only. |
| `software-factory mine <repo>` | Re-mine cases. No model cost. |
| `software-factory benchmark <repo>` | Run the cases already mined. |
| `software-factory status <repo>` | Show the saved profile and the latest scorecard. |
| `software-factory evolve <repo>` | Experimental. Edit the repo's conventions file from failed cases and keep an edit only if the score goes up. |
| `software-factory learn <repo>` | Experimental. Learn conventions from what maintainers changed in an agent's draft before merging. |

Useful flags: `--comment` on `solve` and `watch` to keep one comment on the issue up to date, `-m <model>` for a different model, `--harness <name>` for a different backend, `-n <number>` for how many cases, `--scan <number>` for how far back to look, and `--case <ids>` on `benchmark` to rerun specific cases. Every command has `--help`.

Remote repos are cloned into `~/.software-factory/repos/`, and everything saved for a repo goes in a `.factory/` folder inside that clone.

### Settings

Set these in `.env` or your shell. Everything in `.env` is kept out of the commands the agent and the repo's tests run.

| Variable | Purpose |
| --- | --- |
| `FACTORY_HARNESS` | Agent backend: `agy` (default) or `openrouter`. If `agy` cannot be used and an OpenRouter key is set, OpenRouter is used. |
| `FACTORY_MODEL` | Model to use, for example `gemini-4-neon-high`. Unset, `agy` picks Neon when your sign-in offers it and Hydrogen otherwise. A model your sign-in does not offer is replaced with one it does. |
| `GEMINI_API_KEY` | Optional. Makes Gemini 4 Neon available to `agy` on sign-ins that do not include it. |
| `AGY_BIN` | Path to the Antigravity CLI, if it is not on your `PATH`. |
| `OPENROUTER_API_KEY` | Needed for the `openrouter` backend. |
| `FACTORY_MAX_COST_USD` | Spend limit per agent run on `openrouter`. Defaults to 2, and 0 turns it off. |
| `FACTORY_MAX_TURNS` | Optional cap on tool-call turns per agent run on `openrouter`. |
| `FACTORY_SOLVER_TIMEOUT_SECONDS` | Optional time limit per agent run. No limit by default. |
| `FACTORY_INSTALL_TIMEOUT_SECONDS` | Time allowed for one dependency install. Defaults to 900. |
| `FACTORY_TEST_TIMEOUT_SECONDS` | Time allowed for one run of the test or typecheck command. Defaults to 900. |
| `COMPOSIO_API_KEY` | Optional. Turns on GitHub access through Composio, `pr` and `watch`. |
| `COMPOSIO_USER_ID` | Optional. The Composio user the GitHub connection belongs to. Defaults to `software-factory`. |
| `GITHUB_TOKEN` | Optional fallback for GitHub lookups when Composio is not set up. |

### GitHub Access

Reading public issues needs no setup. To use your own GitHub access, raise pull requests and use `watch`, add a Composio API key:

```bash
echo "COMPOSIO_API_KEY=..." >> .env   # from https://dashboard.composio.dev
software-factory connect              # opens a page to connect your GitHub account
```

The API key is the only thing you set. `connect` creates the GitHub connection through a hosted link, and no GitHub token is stored on your machine. If a lookup through Composio fails, the tool falls back to GitHub's public API (`GITHUB_TOKEN`, then the `gh` login, then anonymous).

## How It Checks Its Work

**A fix from `solve`** is applied to a fresh checkout. The repo's tests and typecheck must pass with it, and the tests it adds must not pass without it. Other people's open pull requests are held to the same two checks.

**A benchmark case** is kept only when all three of these hold in a clean copy of the repo at the commit's parent:

1. The parent's tests pass before anything is added.
2. Adding the commit's tests makes them fail.
3. Adding the maintainers' real fix makes them pass again.

A commit that fails a step is dropped, and the reason is counted in `evals.json`. Cases whose tests need a name the task text never mentions are dropped too, since no fix could pass them.

**Grading** is built so the result reflects the fix:

- The agent's changes are measured against the starting commit, so committing or resetting inside its working copy hides nothing.
- Its edits to test files and test-runner config are dropped before grading.
- Grading happens in a new checkout that receives only its code changes.
- If it changed how tests are run, a control run applies only those changes. If the tests pass there, the result is rejected.

**Task text** is labelled by where it came from, and the scorecard splits the pass count by source:

| Label | Meaning |
| --- | --- |
| `issue` | The GitHub issue the merged PR closed. A user wrote it before the fix existed. |
| `pr` | The merged PR's own description, which can describe the solution. |
| `commit` | The commit message. Used when the repo is not on GitHub. |
| `synthesized` | A model wrote it from the held-back tests. Only with `--synthesize-issues`. |

Use `--issues-only` for a run you plan to share. It keeps only `issue` cases, the same standard SWE-bench uses.

## Limits

- **The repo's toolchain must be installed.** Old commits that need an older toolchain than you have are dropped during mining.
- **Slow test suites make mining slow.** Each candidate runs the test command three times.
- **Five cases is a small sample.** Results move from run to run, so repeat a run before you trust a difference.
- **`watch` needs a running process.** It stops when the command stops. With `--label`, an issue that gets the label after it was opened is not picked up.
- **A fork that is behind is not synced for you.** If your fork lacks the commit a fix starts from, `pr` stops and asks you to sync it.
- **Some projects turn away AI-written pull requests.** Read a repo's contribution rules before you raise one.
- **Old commits may be in a model's training data.** Recent cases are better evidence.

## Contributing

We welcome contributions! Please read our [Contributing Guidelines](CONTRIBUTING.md) for details on:

- How to set up and run it from source
- Where things are in the code
- What a good change looks like
- Pull request process

### Quick Contribution Steps

1. Open an issue first if the change is large
2. Fork the repo and make your change on a branch
3. Try it on a real repo and issue
4. Run `npm run typecheck`
5. Submit a pull request that says what changed and why

## Resources

- [Composio Docs](https://docs.composio.dev) - GitHub connections, triggers and the SDK this tool uses
- [Composio Dashboard](https://dashboard.composio.dev) - Get an API key
- [Antigravity CLI](https://antigravity.google/docs/getting-started/) - The default agent backend
- [OpenRouter](https://openrouter.ai) - The other agent backend
- [SWE-bench](https://www.swebench.com) - The benchmark whose grading approach this follows

## Join the Community

- [Join our Discord](https://discord.com/invite/composio) - Chat with other developers building agents
- [Follow on Twitter/X](https://x.com/composio) - Stay updated on new releases

---

<p align="center">
  <b>Join 20,000+ developers building agents that ship</b>
</p>

<p align="center">
  <a href="https://platform.composio.dev">
    <img src="https://img.shields.io/badge/Get_Started_Free-4F46E5?style=for-the-badge" alt="Get Started"/>
  </a>
</p>

## License

This repository is licensed under the MIT License. See [LICENSE](LICENSE).
