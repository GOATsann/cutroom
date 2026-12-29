/**
 * Good editing practice for Claude, for every user, in two tiers:
 * - UNIVERSAL CRAFT: right for almost any edit (never cover the subject, readable text, no flash frames,
 *   clean audio, look before reporting).
 * - STYLE DEFAULTS that depend on the video (hook timing, cut density, music, caption style): the
 *   person's words and the template's notes for Claude first; else inferred from the project (Made for,
 *   shape, length, kind of footage), and Claude SAYS which defaults it assumed so the person can correct them.
 * Two parts: a short section of the chat's system prompt, and the full page api_docs returns for
 * { page: "editing" }. Tests hold both to a size.
 */

/** In the chat's system prompt: short, the rules that matter on every edit. */
export const EDITING_GUIDE_PROMPT = `Editing practice (api_docs({ page: "editing" }) has the full guide).
Universal craft, for any edit:
- Never put text, captions, titles, stickers or pictures-in-picture over the subject: faces, hands doing the demo, the product or board shown, the action. Use empty space (sky, wall, table edge) inside the safe zones; one text block at a time, titles and captions never overlapping; an outline or box for contrast; readable on a phone; on screen long enough to read (about 3 words a second, at least 1 s, longer with numbers).
- No flash frames (slivers under a quarter second, 1 to 2 frame black gaps), no cut mid-word, no clipped or jumping sound; voice clear over music.
- run_script and render_preview list problems under "subjects" (text over a face, with a clearSpot call) and "pacing" (flash frames, black flashes, short text, cuts nearly on the beat, repeated shots, mid-word cuts, sound cuts that pop, each with a fix.call): fix them unless they are on purpose. The face check sees faces only: look at the pictures for hands, products and the action yourself.
- read_project first; look_at_footage before you choose takes, moments, B-roll or a cover frame (wide, then closer); small undoable steps; after edits render_preview the changed moments and LOOK before you report; say what changed and what you are unsure of.
Style defaults depend on the video: hook timing, cut density, music and caption style follow the person's words and the template notes first. When nothing says, infer from the project (Made for, shape, length; talking head, tutorial, montage or story) and SAY which defaults you assumed so the person can correct them. Short-form rules (the payoff in the first seconds, tight cuts, big captions) are only for short vertical videos; ask when a choice is a matter of taste.`;

/** The full page (api_docs page "editing"). */
export const EDITING_GUIDE_DOC = `# Editing guide (api_docs page "editing")

Two tiers. UNIVERSAL CRAFT is right for almost any edit. STYLE DEFAULTS depend on the video: the person's own words, their comments and the project's template notes for Claude come first.

# Part 1: Universal craft

## Text, captions, titles and stickers
- Never cover the subject: faces, the hands doing the demo, the product, board or screen being shown, the action. Before placing text, look at the frame (look_at_footage; render_preview after an edit) and find the empty area: sky, a plain wall, the table edge, the space beside the person.
- run_script and render_preview list under "subjects" every caption, title, sticker and picture-in-picture that covers a face, with the share covered, a "clearSpot" (the nearest place clear of faces, the safe zones and other text) and its "call" (cutroom.setFrame with that transform: one step). "freeArea" is the largest clear rectangle. "pending" means frames are still being read: preview that range again. The check only finds faces: hands, products, screens and the action you must see in the pictures yourself.
- Keep inside the platform's safe zones (read_project safeZones; the "safeZones" list after edits).
- One text block on screen at a time. A title and a caption never overlap: move the title, or end it before the captions start.
- Contrast: an outline, a shadow or a box behind the text, never thin light text on a bright picture.
- Size: readable on a phone; at most two lines for captions, three for a title.
- Time on screen: about 3 words a second, at least 1 s, half a second more for numbers, prices and names ("pacing" flags shortText).
- Captions of speech come from cutroom.generateCaptions; never type them out.

## Cuts
- No flash frames: a sliver shorter than about a quarter second left by a trim or a split, or a 1 to 2 frame gap (a black flash) on the main video track. "pacing" lists them (flashFrame, gap) with a fix: extend the neighbour, or remove the sliver and close the gap. A run of very short clips in a fast montage is on purpose and is not flagged.
- Never cut in the middle of a word (midWord; the transcript's word times say where the gaps are). Keep natural pauses and every recorded line unless asked; ask before cutting a whole line.
- The same shot twice in a row reads as a mistake (repeatShot).
- Cut on action (a hand reaching, a turn) so the cut hides in the motion. With music and beat markers, a picture cut one or two frames off a beat looks like a miss: snap it (nearBeat). Do not force every cut onto a beat: talking-head cuts follow the speech.

## Audio
- The voice is clear and on top; music sits under speech (the audio kit's auto ducking, or keyframed volume) and comes up in the gaps.
- Even loudness between clips; no clipped peaks (lower a clip that distorts rather than raising everything).
- No pops: a hard sound cut where the sound jumps clicks (audioPop lists those; cuts in silence or at a matching level are fine); a one-frame fade on each side fixes it. J and L cuts (the sound leading or trailing the picture) smooth a cut in a conversation.

## Picture
- B-roll matches what is said at that moment: look at the B-roll file (look_at_footage with media) and pick the part that shows it.
- Never zoom, crop or punch in so far that the thing being explained leaves the frame or a face is cut at the eyes.
- Keyframed moves are eased and slow enough to follow; one move at a time.
- Transitions sparingly; when used, the same kind throughout. Match color between clips of one scene.

## Process
1. read_project first: the clips, the comments, the template notes, the safe zones. Then look_at_footage: the whole file or timeline, then closer at the parts that matter, then one frame full size for a cover frame or to check focus and eyes. It also shows files in Media that are on no timeline.
2. Small, undoable steps: one script per idea, with a clear description.
3. After an edit, render_preview the moments you changed and LOOK at the pictures: text over a face or a hand, text cut off, a black frame, a jump. Fix, then preview again.
4. Fix what "subjects", "safeZones" and "pacing" list, unless it is on purpose (the person asked, or a montage).
5. Report what you changed (which clips, at what times), which style defaults you assumed, and anything you are unsure of.

# Part 2: Style defaults (they depend on the video)

Order: what the person says, then the template notes for Claude, then what the project suggests. When you infer, SAY it in your reply ("I treated this as a short vertical tutorial: payoff in the first 2 s, cuts every 2 to 4 s, word-by-word captions. Tell me if it is something else.").

Infer from: Made for (Instagram, TikTok, YouTube Shorts: short-form), the shape (9:16 vertical, 16:9 wide), the length, and the footage: a talking head, a tutorial or demo, a montage to music, a story or vlog, an interview.

- Short vertical (9:16, under about 90 s, made for a platform): the payoff or the question in the first 1 to 3 s, no logo or greeting first; tight cuts (dead air out); captions on, large, a few words at a time; music under the voice or none.
- Wide and longer (YouTube, a course, a film): no forced hook; an intro may set the scene; slower cuts that let shots breathe; captions only when asked (or as subtitles, small, at the bottom); chapters or titles between parts.
- Talking head: cut on the speech (silences and false starts out, natural pauses kept); a small punch-in hides a jump cut; music low or none.
- Tutorial or demo: hold on the hands and the result long enough to see them; text names the step, never over the work.
- Montage to music: cuts on the beats and drops; short clips are fine here; transitions match the music.
- Story or interview: pacing follows the story; keep the reactions; J and L cuts between speakers.

Ask when a choice is a matter of taste (which take, which music, how long the intro is) instead of guessing big.
`;
