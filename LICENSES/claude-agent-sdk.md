# The Claude Agent SDK and its command

Cutroom's built-in chat runs Claude through Anthropic's Claude Agent SDK. Two npm packages from
Anthropic are part of the app:

| Package | What it is | Where it is in the app |
|---|---|---|
| `@anthropic-ai/claude-agent-sdk` 0.3.332 | The SDK's JavaScript code | Inside `app.asar` |
| `@anthropic-ai/claude-agent-sdk-<system>` 0.3.332 | The native `claude` command for one system (`claude.exe` on Windows) | Next to `app.asar`, in `app.asar.unpacked/node_modules/@anthropic-ai/` |

**Both are Anthropic's proprietary software. They are not open source, and Cutroom's Apache
License 2.0 does not cover them.** Each package carries this notice in its `LICENSE.md`:

> © Anthropic PBC. All rights reserved. Use is subject to the Legal Agreements outlined here:
> https://code.claude.com/docs/en/legal-and-compliance.

Using Claude in Cutroom needs your own Anthropic account, and your use of it is governed by
Anthropic's terms on that page, not by Cutroom's license.

## Shipped unchanged

Cutroom does not modify either package. The `claude` command in the app is the same file, byte for
byte, as the one in Anthropic's npm package:

- On macOS it keeps Anthropic's own code signature. Cutroom's build does not sign it again
  (`mac.signIgnore` in `electron-builder.config.cjs`).
- Every build compares the SHA-256 of the packed command with the file in the npm package, before
  and after code signing, and fails if they differ (`scripts/after-pack.cjs`).

## Names

Cutroom is an independent project. It is not affiliated with or endorsed by Anthropic. Claude and
Claude Code are trademarks of Anthropic.

The separate package `@anthropic-ai/sdk` is open source; its license text is in
`THIRD-PARTY-NOTICES.txt`.
