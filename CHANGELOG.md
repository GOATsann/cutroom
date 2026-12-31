# Changelog

All notable changes to Cutroom are listed in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and Cutroom uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). While the version is 0.x, project
files and the agent API can change between minor versions.

## [0.1.0] - Unreleased

The first public version.

### Added

- Templates have slots. Make template keeps the whole video, and its camera clips become slots for the next video. The old footage stays as an example. Drop your clips on the slots, or press Make the video and Claude fills them, makes the captions and changes the text. Export tells you when a slot still shows the example.
- The box where you write a comment can add a marker instead (Comment or Marker).
- In a project made from a template, Media lists only the files you add, not the template's own files. Claude is told which files came with the template.
- New project can start from a template.
- The chat's "open comments" chip no longer counts markers.
- With many files in Media, the divider between Media and a tool's settings follows the pointer. The long list pushed the settings smaller, so the divider jumped down and could not be dragged up.
- Stop also works when it comes just before a look at the footage or a preview starts (it was missed, and the work went on to its end).
- Claude's helper agents may work as long as they need. They were cut off after 10 minutes, and Claude then said that you had stopped it.
- Several agents can edit at the same time, each on its own timeline: a change on one timeline no longer refuses a script for another one. render_preview and make_animation take a `timeline`, so an agent can check its work without changing what you see. The chat shows how many helpers work, and that a queued message waits for them. "Show on timeline" goes to the timeline the edit is on.
- Claude looks at every cut it made before it says it is done: the frames before and after each cut, and where a sentence or loud sound is cut off.
- Auto captions: every caption of a set has the same text size. In a vertical project a caption with long lines was drawn smaller than the others, each by its own amount; now the lines are as long as fit at the style's size (fewer words in a caption, another line break). Captions you sized yourself and saved projects stay as they are.
- Claude is told where a voice is left without words: when something is said that speech-to-text did not write down, the captions answer and a look at the footage name those stretches in one short line ("voice without words: 5.4–7.9 s; listen or look there"), so Claude looks there before it cuts. A project saved with such a note opens in this version and later ones, not in an earlier test build.
- Auto captions: a line you say twice (a slip and a new start) is in the transcript twice, each telling with its own times. Speech-to-text used to write it once, so the slip could not be seen in the words, and a caption word stood still over the other telling. Only the stretches where the voice goes on with no words are heard a second time: about a second more for a talk with slips, nothing for one without. A word now ends with its voice, never seconds later.
- Errors: "ffmpeg failed" also gives the last error when a long run printed errors it got over first (a damaged file, then a full disk), a failed frame of look_at_footage never gives a graphics driver's lines, and control characters are taken out of the text.
- Sound: a file with two or more sound streams has its stream named in every read, the first one too (left to itself ffmpeg takes the stream with the most channels, which can be one it cannot decode). A file that cannot be read is not asked again on every call, and an answer made while ffmpeg did not respond is not kept.
- render_preview says when its range starts at or inside a crossfade, which is then not in the pictures or is drawn shorter.
- A phone clip recorded with spatial audio (its first sound stream is one ffmpeg cannot read) is read by its stereo stream everywhere, not only in the export: the waveform, speech-to-text, beats, line up by sound, the sound at a cut, Enhance voice, media operations, speed copies and chat attachments. The codec shown for the clip is that stream's. Files with one sound stream are read as before.
- Export: a zoom or push-in on a clip that also fades to black, has a drop shadow or a mask renders (it stopped with "Invalid argument").
- Export: a phone clip recorded with spatial audio exports. Its first sound stream is one ffmpeg cannot read, and that stopped the whole export; the stereo stream beside it is used.
- Claude's preview of a range that starts right at a transition renders (it was refused as a damaged project).
- When a render fails, the message says what went wrong (the first line that names the cause), not the last lines a graphics driver printed.
- Feedback: tell your agent what bothers you about Cutroom, and it writes a report. You read it, change it and post it as an issue on GitHub; Cutroom sends nothing by itself.
- Export: a cut inside a stretch where nothing moves (a screen recording) shows its picture, not black.
- Video skills: Cutroom ships with a copy of the public [video-skills](https://github.com/GOATsann/video-skills): how to plan an edit, find the good moments, cut, edit to music and make covers.
- Skills: Claude and outside agents open know-how before a job (how to edit footage, how to write an animation), the chat shows which skill was used, and Settings > Agents > Skills turns each one off.
- Claude looks at your footage before it chooses: the whole file or timeline as small frames with their times, then closer, then one frame full size. It works for every file in Media, also in Plan mode.
- Sync by audio: select clips from several cameras or microphones, right-click the one that should stay, and the others line up with it.
- Trusted files stay trusted after the computer restarts (macOS asked again, and Home lost pictures).
- A right-click on one of several selected clips keeps the selection.
- Write to Claude while it works: the message waits in the chat and goes when Claude is done.
- Preview a file from the Media menu, without adding it to the timeline.
- The Export window says when everything is exported, with Show in folder as its main button.
- JPEG photos attached to a chat message reach Claude (their message did not go).
- **Projects.** Home with new project sizes (Auto, 9:16, 16:9, 1:1, 4:5), recent projects and
  folders as series. A project is one `<Name>.cutroom` file with a `media/` folder beside it, and
  it saves itself.
- **Timeline editing.** Video, audio, caption and text tracks. Move, trim, split, ripple delete,
  slip, duplicate, copy and paste, reorder, snapping, an In/Out range, J/K/L playback and
  full-screen video.
- **History.** Undo and redo, with every change recorded under your name or the agent's name.
- **Adjustments on a range** of a clip (color, volume, opacity) without splitting it.
- **Clip tools.** Transform, crop, canvas, color filters and Adjust, freeze frame, reverse,
  replace media, and separate audio that stays linked.
- **Several timelines** in one project (up to 40), and agent versions of a timeline that you
  accept or reject.
- **Keyframes** on position, scale, rotation, crop, opacity, color values, volume and mask
  values, with four easings and presets (picture in picture, punch in, push in, Ken Burns,
  scroll).
- **Speed** from 0.1x to 100x, with speed curves.
- **Masks and keying.** Six mask shapes, borders, round corners, drop shadows and chroma key.
- **Remove background**, run on your computer.
- **Text.** Titles, captions, shapes and counters, with text animations.
- **Auto captions** from speech, made on your computer with whisper.cpp, with word timing and
  rules for filler words, censoring and numbers.
- **Audio.** 26 bundled sound effects, auto ducking, bleeps, Enhance voice, beat and drop
  detection, Cut to the beat, and loudness normalized at export.
- **Animation clips.** Motion graphics written as code by the agent and rendered on your
  computer.
- **Transitions.** Crossfade, fades, nine effects and a seamless loop.
- **HDR and HEIC.** HDR clips preview in standard range and export in SDR or HDR. HEIC and HEIF
  photos are converted for display.
- **Templates and presets.** Any project can become a template. Caption styles, text animations
  and export settings can be saved.
- **Export.** MP4 with a choice of aspect ratio, resolution, frame rate and quality. Captions in
  the picture, as an `.srt` file, both, or off. Several timelines in one go.
- **Faster exports.** On Linux and Windows, an SDR export uses the graphics card's encoder (NVIDIA,
  AMD or Intel) for Medium and Small when a trial encode shows that it works on the computer, and a faster libx264
  setting otherwise. High stays on libx264. Parts of an export are encoded side by side where the
  processor, the free memory and the encoder allow it. "Encoder: Best quality (slower)" in the
  Export dialog keeps the slower libx264 setting and the smallest file. On macOS the converted
  copies of HDR clips are made only for the parts a timeline shows, at the size it shows them, and
  are kept for the next export (up to 8 GB). Render machines pick their own encoder the same way.
- **Checks.** Safe zones for Instagram Reels, TikTok and YouTube Shorts, a pacing check, and a
  check for text or pictures that cover a face.
- **Comments and markers** on the timeline. Comments follow their clip and can be resolved.
- **Built-in chat with Claude**, through Anthropic's Claude Agent SDK, with two access levels.
- **MCP server for other agents**, over HTTP on this computer while the app is open and over
  stdio from a source checkout. Agents edit with sandboxed scripts against a typed Cutroom API.
- **Render machines.** Animations, remove background, export and auto captions can run on
  another computer over SSH, on its GPU when it has an NVIDIA card.
- **Update notice.** A released build checks for a new version at most once a day and can be told
  to stop. Nothing is installed automatically.
- **Packages** for macOS (Apple silicon and Intel), Linux (x64 and arm64, `.deb` and AppImage)
  and Windows (x64).
- **Media: select several files and remove them from the project.** Click, Cmd or Ctrl+click,
  Shift+click, Cmd or Ctrl+A and Escape select files in Media. The right-click menu and the Delete
  key remove them from the project (the files stay on your computer), add them to the timeline one
  after the other, or select the files no timeline uses. Several files can be dragged to the
  timeline together. A file that a clip on any timeline still uses is not removed, and the message
  says which timelines use it.
- **Timeline tabs: select several.** Cmd or Ctrl+click and Shift+click select tabs; Duplicate and
  Delete in their menu then act on all of them as one undo step.

### Fixed

- Home shows a picture for every project (it used to stop after the first ones), and a project
  whose first clip's file is missing shows its next usable picture.
- `cutroom mcp` started from another folder finds the bundled sound effects, and a missing sound
  effect file is no longer reported as an unknown name.
- `cutroom mcp` writes its log lines to standard error, so its standard output holds only its own
  messages.
- A clip brought back by Undo on one timeline brings back its file when that file was removed from
  the project in the meantime.

### Known limits

- The macOS builds are not signed or notarized by Apple yet.
- The Windows build has not been tested.
- See the Limits section of the README for the rest.

[0.1.0]: https://github.com/GOATsann/cutroom/releases/tag/v0.1.0
