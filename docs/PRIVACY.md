# Privacy: what Cutroom sends and downloads

Cutroom edits on your computer. Your projects and footage stay there unless you send something
yourself: a message in the chat, captions through one of the two caption rules that use Claude, a job
to a render machine you added, or a report about Cutroom that you post. Cutroom has no account, no analytics and no crash reports.
This page lists every connection the app makes.

## The update check

A released Cutroom checks for a new version at most once a day. It sends one request to
`www.theonlygoatsan.com` with three things: the Cutroom version, the operating system (mac, linux
or windows) and the processor type (arm64 or x64).

```text
GET https://www.theonlygoatsan.com/api/cutroom/latest?v=0.1.0&os=mac&arch=arm64
```

A system or processor type that Cutroom does not know is sent as `other`. The request carries the
header `User-Agent: Cutroom`. It sends no name, account, device ID, cookie or anything from your
projects.

**What the server keeps.** The address goes live with the first packaged release. Until then it
does not answer and nothing is counted. From then on, the server adds one to a count for that day,
version, system and processor type, and answers with the newest version and its download link. It
does not keep your IP address, and the site keeps no access logs for this address. (As with any
website, the hosting provider, Amazon Web Services, handles the address to deliver the answer.) The
counts are used only to know roughly how many people use Cutroom and on which systems. Download
counts come from GitHub, which counts each download of a release file.

**Where the server is.** The server is part of the maintainer's website (theonlygoatsan.com). Its
code is not in this repository, so you cannot check the paragraph above from the source here. What
the app sends is in this repository: `src/shared/updates.ts` and `src/main/updates.ts`.

**Turning it off.** Settings > General > Check for updates. With it off, Cutroom sends nothing.
Setting the environment variable `CUTROOM_UPDATE_URL=off` turns it off too.

**A build from source never checks for updates.** Only a packaged release does.

Cutroom never installs an update by itself. The notice has a Download link that opens in your
browser.

## The chat

The built-in chat is Claude, through Anthropic's Claude Agent SDK. It runs Anthropic's own Claude
Code program on your computer. That program talks to Anthropic, or to the cloud provider you set
up for it. Cutroom has no server in between.

When you use the chat, these go to Anthropic (or your cloud provider):

- Your messages, and with each one the playhead position, the selection and the open comments.
- What the chat's tools read while they work: the project as text (tracks, clips, captions,
  comments, recent history), including the full paths of your media files, which can contain your
  user name and folder names.
- Attachments you add: pictures, key frames of a video, text, PDFs, and transcripts made on your
  computer. Preview pictures that the chat renders to check its work are sent the same way.
- With "All files and tools" access, anything else the chat reads on your computer while it
  works.

Original video and audio files are not sent. They stay on your computer.

The Claude Code program saves chat sessions in `~/.claude/` in your home folder, the same folder
a separate Claude Code install uses. Cutroom creates that folder at start if it is not there.

Anthropic's terms and privacy policy apply to what the chat sends:
<https://www.anthropic.com/legal/privacy>.

### Two caption rules use Claude

Auto captions are made on your computer. Two of their rules are the exception: "Write in Latin
letters" and "Expand acronyms". When you turn one of them on, Cutroom sends the words of the
captions it is making to Claude, outside the chat, in the same way the chat reaches Claude. It
sends the words as text and the language, up to 5,000 words per run. No sound and no picture is
sent. The other caption rules run on your computer.

### The model list

When Cutroom starts, and at most once a day, it runs the Claude Code program for a moment to read
the list of models the chat can use. This happens whether or not you ever open the chat. Cutroom
sends no message and nothing from a project. The program starts with the API key you saved, or
with the Claude Code setup it finds on the computer, and it can contact Anthropic (or your cloud
provider) with that. What the program itself sends during this read was not measured for this
page. With no key and no setup, the read fails and Cutroom keeps the list from an
earlier read, or uses a built-in one.

### The API key

The API key you add in Settings > Agents is used for the chat, the two caption rules and the
model list, and for nothing else. Cutroom passes it to the Claude Code program in that program's
environment. With "All files and tools" access, the commands Claude runs on your computer are
started by that program and can read the key, and what a command prints stays in the chat and in
its saved session. With "Project and Cutroom tools", which is the default, the chat cannot run
commands.

Nothing from a project goes to Anthropic unless you use the chat or one of the two caption rules.

## Other agents

Agents you connect yourself reach Cutroom through a server on `127.0.0.1`, which only programs on
your computer can reach, with a key per agent. Such an agent sees the same project text as the
chat, including media file paths. Where that text goes next depends on the agent you connected.
Agent keys are stored in Cutroom's data folder, readable only by you.

## Reports about Cutroom

When you tell your agent what bothers you about Cutroom, it can write a report for you. Cutroom does not send
it. "Open on GitHub" opens your browser at Cutroom's issue form with the report in the link, so GitHub gets the
text at that moment, and it becomes a public issue when you submit the form.

A report has a title, what happened, what you would like, and one line with the Cutroom version, the system
(macOS, Windows or Linux) and the name of the agent. You see all of it before the form opens, and you can change
it. Cutroom takes out file paths, email addresses and keys it recognizes. No project, media, picture or chat
goes with it. Settings > Agents > Skills > Feedback turns this off.

## Files Cutroom downloads

Cutroom downloads some tools and models the first time they are needed. Each comes from a fixed
https address and is checked against a fixed SHA-256 before it is used. The server you download
from sees your IP address, like any website does. Nothing about you or your projects is sent.

| What | When | From |
| --- | --- | --- |
| Cutroom's ffmpeg (Linux and Windows only) | First start | github.com (the BtbN/FFmpeg-Builds project) |
| The speech-to-text command (Linux and Windows only) | First start | github.com (the whisper.cpp project) |
| A speech-to-text model (about 490 or 570 MB) | First start, and when you pick another model | huggingface.co |
| The remove-background model (55 MB) and its runtime | First use of Remove background | huggingface.co and cdn.jsdelivr.net |
| The face model for the "covers the subject" check | First use of the check | raw.githubusercontent.com |

On macOS, ffmpeg and the speech-to-text command are inside the app.

The chat can also download a file from an https address into the project's media when you ask it
to (up to 500 MB).

The page that renders animation clips has no network access.

## Converted copies of HDR clips

On macOS an SDR export reads HDR clips through converted copies of the parts the timeline shows.
Cutroom keeps these copies in the `hdr-export-copies` folder inside its data folder, so that the
next export of the same footage does not convert them again.

- The folder holds at most 8 GB. When it is full, the copies used longest ago are removed first.
  A copy of a file that has changed since is removed too.
- A copy's file name holds only hashes and numbers. It does not hold the name or the folder of
  your clip.
- The copies stay on your computer. The one exception is an export that you send to a render
  machine: the copies it reads go there like the rest of the job's footage (see below).
- You can delete the folder at any time while no export is running. Cutroom makes the copies
  again when an export needs them.

## Render machines

A render machine is another computer you added in Settings > Render machines. Cutroom reaches it
with your own `ssh`, your `~/.ssh/config` and your key agent. It never stores a password or a
key.

- Cutroom asks before footage goes to a machine for the first time.
- For a job, Cutroom sends the part of each source file that the job uses, and the job's
  settings. The result comes back to your computer. Preview copies always stay on your computer.
- Files are sent under plain names such as `in-3.mov`. The names of your source files are not
  sent.
- Cutroom deletes a job's folder on the machine when the job ends. The worker and its tools stay
  in `~/.cutroom-worker`; remove that folder when you stop using the machine. While a job runs on
  a rented machine, its provider can reach the files.
- The worker on that machine downloads its own tools, each pinned by SHA-256: Node.js
  (nodejs.org), onnxruntime (registry.npmjs.org, and api.nuget.org for the GPU build), Chrome
  Headless Shell (storage.googleapis.com), ffmpeg and whisper.cpp (github.com), the models above,
  and on NVIDIA cards NVIDIA's CUDA runtime and cuDNN (files.pythonhosted.org).

## The test suite

The tests never call a model or the update server. The first end-to-end run downloads the
whisper.cpp command and a small speech model into a cache folder outside the repository (see the
README's Tests section).

## Questions

Open an issue at <https://github.com/GOATsann/cutroom/issues>. For a security problem, follow
[SECURITY.md](../SECURITY.md).
