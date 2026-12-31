# Wording in Cutroom

How Cutroom talks to people: the house rules, how they are checked, and the terms the app uses.

The words people read live in `src/renderer/src/strings.ts`, grouped by where they show (clip
bar, sheets, timeline, Agents page, toasts and so on), so a wording pass reads one file. Refusals
and History lines live in the core (`src/core/apply.ts` and the files beside it), because the
editor, the main process and agents share them. Autosave's words are in `src/shared/autosave.ts`.

## The house rules

1. **Short, simple, to the point.** One idea per line. A label is a word or two; a hint is one
   sentence.
2. **Standalone in its context.** A label makes sense where it sits, without the reader knowing
   what is around it or what the code calls it.
3. **The word creators already know.** If CapCut, Premiere or Resolve has a term for it, use that
   term instead of an invented word (Range, Adjustment, Ripple delete, Freeze frame, Transform,
   Canvas, Separate audio, Proxy). Keep it short. Tooltips stay plain: they say what it does in
   everyday words ("Delete and close the gap"). No internal words: MCP, SDK, script, API, ids,
   commands, or frames as a unit of meaning outside the timeline. US spelling (color, center).
   One exception: "Anthropic API key", because that is the name the Claude Console gives it.
4. **Say what the person sees.** "Later clips move right to make space", not "Move the clips after
   it".
5. **Don't make people choose what they would not understand.** Pick the default editors expect
   and remove the choice (a speed change always moves later clips; a crossfade overlaps the clips
   when it needs to) instead of rewording it.
6. **Plain verb over a verb-noun phrase.** "Remove access", not "Revoke"; "Shifted the footage",
   not "Slipped" (in History lines and tooltips; the API and its reference say slip).
7. **No throat-clearing or meta words.** Lead with the fact or the action ("Crossfade added. The
   clips overlap by 0.5 s.").
8. **No em dashes, no dramatic colons, no exclamation marks.** A colon only before a list or the
   fix.
9. **No false agency.** Tools do not "decide" or "listen"; say what happens ("Agents connect at",
   not "Cutroom listens on").
10. **Keep facts, scope and certainty.** Numbers, names, keys and limits stay exactly as they
    are; a rewrite never adds a promise.
11. **Contractions are fine** where they read more naturally ("doesn't", "can't").
12. **Sentence case** everywhere; tool names are the only capitalized words inside sentences
    ("under Transitions").
13. **Sheets hold only what you need to act.** No explanations of behavior: people see the
    behavior when they use it. An empty state that says what to do stays ("Nothing else in Media
    fits this clip. Choose a file instead.").
14. **A tooltip says one thing.** Its name and shortcut, or what it does; never a second sentence.
15. **A refusal says how to fix it.** The next step is in the same message ("\"talk.mp4\" is too
    short for a crossfade. Choose a longer clip, or use a fade from black.").
16. **Nothing is said while things go well.** No "Saved" notes: "Saving…" shows only while a write
    is slow, and a problem shows with its fix beside it ("Can't save: the disk is full." with Try
    again).
17. **Messages people write through the app are in their voice.** What the chat sends for the
    person is in the first person ("Please do my open comments"), never "the user".

Rules 6 to 12 follow the unslop writing guide (`theclaymethod/unslop`), applied to interface text.

More conventions that follow from the rules:

- Times read like the ruler: "0:04–0:09", with an en dash between the two times.
- Say "at the playhead", never "at playhead".
- An ellipsis is the one character "…", never three dots. A menu item that opens a dialog ends
  with it ("Export video…").
- Say audio, never "sound"; color or style, never "look".
- Who did something is a name: "You", "Claude", or the name an outside agent gives. An outside
  agent is marked "external".
- The permission modes of the chat keep Claude Code's own names (Default, Accept edits, Plan mode,
  Auto mode, Don't ask, Bypass permissions), because that is the word their users already know.

## How the rules are checked

- `tests/core/m31-polish.test.ts` reads every string in `strings.ts` and every user-facing text
  literal in the renderer. It fails on an internal word (slip, detach, blade, MCP, SDK, script,
  API), on an invented word that has an industry term (marked part, range edit, separate sound,
  text look and others), on British spelling, on an em dash, on "the clips after it" and "Make
  room", on "at playhead", and on three dots at the end of a label. It also pins the names of the
  tool groups and of the tools listed in the glossary.
- `tests/e2e/terms.spec.ts` checks rule 3 in the running app: the clip bar, the sheets, the menus
  and the messages show the industry terms.
- The pull request template asks that new or changed words follow this file.

Agent-facing names are held to the same terms: the API reference (`src/api/types.ts`), the tool
descriptions and the chat's system prompt say slip, ripple delete, freeze frame, transform,
canvas, separate audio, range and adjustment.

## Glossary

| Term | What it means in Cutroom | Not |
|---|---|---|
| Range | The span of time marked with In and Out (drag on the ruler, or I and O) | marked part |
| Adjustment | A color, volume or opacity change on a range, shown as a strip on the clip | part edit, range edit |
| Ripple delete | Delete and close the gap (those plain words are its tooltip) | |
| Slip | Shift the footage inside a clip. The API and its reference say slip; the app says "shifts the footage inside the clip" | |
| Split, Split tool | Cut a clip at the playhead; the tool that cuts where you click (B) | blade |
| Freeze frame | A still of one frame, held for a length | hold a frame |
| Transform | A clip's position, scale and rotation | position (as the tool's name) |
| Canvas | What fills the frame where the picture does not cover it: black, Blur or Color | background |
| Color | The group that holds Filters, Adjust, Chroma key and Remove background | look |
| Audio | Everything you hear; the group that holds Volume and the audio tools | sound |
| Separate audio | Put a clip's audio on its own track, still linked to its picture | detach, separate sound |
| Text style | The saved font, color and layout of a caption or text | text look |
| Text | A text clip on a Text track (the bar's tool is "Text") | title (as the tool's name) |
| Captions | Text on a Captions track; Auto captions makes them from speech | |
| Animation | On text: In, Out and Loop, each with a preset, a Length and an Easing. Also an animation clip made by an agent | |
| Keyframe | A value pinned at a moment; Easing is Linear, In, Out or In and out | |
| Speed curve | A speed that changes across the clip (a speed ramp) | |
| Proxy | A lighter copy that plays smoothly in the preview; exports use full quality | |
| Timeline | One of the project's independent edits, shown as a tab | sequence, version (for a tab) |
| Claude's version | A copy of a timeline that Claude edited, waiting for Accept or Reject. The API calls it a proposal | proposal (in the app) |
| Comment | A to-do on the timeline: open until it is resolved | |
| Marker | A named, colored flag on the ruler, with no open or resolved state | |
| Beat, drop | Marks on a music clip. "Marker" alone always means the ruler's flag | |
| Tasks | The panel that lists background work: exports, renders, preview copies, captions | jobs (in the app; the API says jobs) |
| Safe zones | The parts of a 9:16 frame that a platform's interface leaves clear; "Made for" picks the platforms | |
| Template | A finished video used as the start for the next one | |
| Slot | A place in a template for your own clip. It shows the template's example until you fill it. A camera clip that "stays the same" is no slot | placeholder, pin, Keep in template |
| Render machine | Another computer that does heavy jobs for this one | |
| Access | What the built-in chat may use: Project and Cutroom tools, or All files and tools | |
| Skill | Know-how that Claude and outside agents open before a job. The chat's card reads "Used skill: Covers"; Settings > Agents > Skills turns each one on or off | |
| Remove access | Take away an agent's key | revoke |

Words that were already the industry words stay as they are: Speed, Reverse, Duplicate, Replace,
Crop, Opacity, Filters, Adjust, Transitions, Crossfade, Fade from black, Fade to black, Volume,
Fade in, Fade out, Mute, Solo, Snapping, Tracks, History, Export, Project and Undo.

Test ids, command names, the edit keys in the project file (`look`, `position`, `background`) and
the file format keep their original names, so project files, scripts and tests stay valid. They
are code, not wording.
