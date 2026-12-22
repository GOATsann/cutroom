# Contributing to Cutroom

Thank you for wanting to help. This page says how to set up, what to run before you open a pull
request, and the few rules the project keeps.

By taking part you agree to the [code of conduct](CODE_OF_CONDUCT.md). For security problems,
follow [SECURITY.md](SECURITY.md) and do not open a public issue.

## Before you start

- For a bug, open an issue with the steps to reproduce it, unless the fix is obvious and small.
- For a new feature or a change in behavior, open an issue first and describe what you want to
  build. It saves you from writing something that does not fit.
- Small fixes to wording and documentation can go straight to a pull request.

## Setup

You need Node.js 22.12 or newer, git, and ffmpeg and ffprobe on your PATH. The README's
[Build from source](README.md#build-from-source) section has the full steps, including the extra
step on Ubuntu 23.10 and later.

```sh
git clone https://github.com/GOATsann/cutroom.git
cd cutroom
npm install
npm run dev
```

## Commands

| Command | What it does |
| --- | --- |
| `npm run dev` | Runs the app in development mode with live reload. |
| `npm run build` | Makes the production build in `out/`. |
| `npm start` | Runs the production build. |
| `npm test` | Runs the unit tests (Vitest). |
| `npm run typecheck` | Checks the TypeScript types. |
| `npm run api-docs` | Regenerates the agent API reference from `src/api/types.ts`. |
| `npm run e2e` | Builds the app twice (normal and test build) and runs the end-to-end tests (Playwright). |
| `npm run dist` | Makes the installers for the system you are on. |

## Tests

Every change in behavior needs a test. Before you open a pull request, run:

```sh
npm run typecheck
npm test
```

Also run the end-to-end tests that cover what you changed, for example:

```sh
npm run build
npm run build:e2e
npx playwright test tests/e2e/smoke.spec.ts
```

The full end-to-end run (`npm run e2e`) takes a long time and opens many windows. Run it when
your change touches many parts of the interface.

**Unit test or end-to-end test?** If a check can be made without the app window (a calculation, a
command, a file format, an API call), write a unit test in `tests/core/`. An end-to-end test in
`tests/e2e/` is for what only the running app can show: what is on screen, what a click does,
what plays. [docs/TESTS.md](docs/TESTS.md) has the full rule, the cleanup rules for tests, and a
map from each feature to its tests.

If you change `src/api/types.ts`, run `npm run api-docs` and commit the result. A unit test fails
when the generated reference is out of date.

## Wording

Every word a person sees in the app follows the rules in [docs/WORDING.md](docs/WORDING.md):
short and plain, the term editors already know, sentence case, no internal words. The strings
live in `src/renderer/src/strings.ts`, and a unit test checks them against the rules.

The interface follows the design system in [docs/DESIGN.md](docs/DESIGN.md). Use its tokens for
color, type and spacing.

## Code

- TypeScript everywhere. Keep `src/core/` free of Electron, Node and React imports. It is the
  pure timeline model, and the app, the sandbox and the stdio command all use it.
- Every edit to a project is a command with an author. A new way to change a project needs a
  command (or builds on existing ones), so undo, History and agents all get it.
- If you add something an agent should be able to do, add it to the Cutroom API in `src/api/` and
  describe it in [docs/AGENTS.md](docs/AGENTS.md).
- Every file the app downloads must come from a fixed https address and be checked against a
  fixed SHA-256 before it is used.
- If you add a dependency, a model or a bundled asset, name it and its licence in the pull
  request, and add it to `LICENSES/` when it ships with the app or is downloaded by it.
- Keep the versions in `package.json` exact. The repository's `.npmrc` sets this up.

## Pull requests

- Branch from `main` and keep one topic per pull request.
- Say what changed and why, and how you tested it. Add a screenshot or a short recording for a
  change you can see.
- Add a line to the Unreleased section of [CHANGELOG.md](CHANGELOG.md) when a user would notice
  the change.
- Do not include private paths, keys, or media you do not have the right to share.

## AI-assisted contributions

Cutroom is built for working with AI agents, and changes written with their help are welcome.
The rules are the same as for any other change, and you are the author:

- Read and understand every line you submit. You must be able to explain it and answer review
  questions about it yourself.
- Run and test the change yourself. "The agent said the tests pass" is not a test run.
- Check that the change contains nothing you have no right to contribute.
- Keep pull requests small enough for a person to review.

Pull requests that look generated and unchecked may be closed without a detailed review.

## Licence of contributions

Cutroom is licensed under the [Apache License 2.0](LICENSE). By submitting a contribution you
agree that it is licensed under the same licence, as section 5 of the licence describes, and you
confirm that you have the right to submit it.
