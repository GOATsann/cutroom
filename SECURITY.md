# Security policy

## Reporting a vulnerability

Please report security problems privately. Do not open a public issue, pull request or discussion
for them.

1. Go to the repository's **Security** tab: <https://github.com/GOATsann/cutroom/security>.
2. Press **Report a vulnerability**.
3. Describe the problem, the version and system you saw it on, and the steps to reproduce it. A
   small project file or script that shows it helps a lot.

You can expect an acknowledgement within 7 days. Please give the maintainers reasonable time to
fix the problem before you publish details. You will be credited in the release notes if you want
to be.

## Supported versions

Only the latest release gets security fixes. Cutroom is at 0.x and has no long-term support
versions. If you build from source, please check that the problem is still there on the `main`
branch.

## In scope

- The desktop app: the main process, the window's isolation from it, and the way project files,
  templates and media files are read.
- The script sandbox that runs agents' scripts (QuickJS in a worker). A script that reads or
  writes files, reaches the network or leaves the sandbox is a vulnerability.
- The local MCP server on `127.0.0.1` and its agent keys.
- File trust: a project file or template that makes Cutroom read or write a file the person did
  not allow.
- Downloads the app makes for itself or for an agent (tools, models, chat attachments and media
  downloads), including their hash checks.
- Render machines: what Cutroom runs over SSH and what it installs on the other computer.
- The update check and the links it can open.
- The release workflows, the pinned tools in `build/tools.json` and the published release files.

## Out of scope

- What the chat does when you gave it "All files and tools" access. That level is meant to reach
  your files and programs. This includes the saved API key: the commands Claude runs at that
  level can read it from their environment.
- The permission prompts and behavior of Anthropic's Claude Code program itself. Report those to
  Anthropic.
- Problems that need an attacker who can already run programs as you on the same computer, or who
  can already change your environment variables.
- Running Cutroom with Chromium's sandbox turned off (`CUTROOM_NO_SANDBOX=1` or
  `ELECTRON_DISABLE_SANDBOX=1`). The documentation warns about this.
- Vulnerabilities in third-party tools with no effect on Cutroom. Report those to their projects.
  If Cutroom pins a vulnerable version in a way that matters, that is in scope.
- The maintainer's website. Only the update check's address
  (`https://www.theonlygoatsan.com/api/cutroom/latest`) is in scope.
