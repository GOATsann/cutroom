---
name: cutroom-editing
description: >-
  How to edit footage well in Cutroom and check your own work. Open it before you cut, caption, title or place anything
  over footage. Where text goes so it never covers a face or the action, cuts, audio, picture, the "subjects",
  "safeZones" and "pacing" lists that run_script and render_preview return and how to fix what they list, and the style
  defaults for each kind of video.
---

# Editing in Cutroom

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
- A line said twice (a slip, then a new start) is in the transcript twice, each telling at its time. Where an answer says "voice without words", something is said there that is not written down: look or listen there before you cut around it.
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
1. read_project first: the clips, the comments, the template notes, the safe zones. Then look_at_footage: the whole file or timeline, then closer at the parts that matter, then one frame full size for a cover frame or to check focus. Before you say anything about eyes or an expression, look at that face alone (area). It also shows files in Media that are on no timeline.
2. Small, undoable steps: one script per idea, with a clear description.
3. After an edit, render_preview the moments you changed and LOOK at the pictures: text over a face or a hand, text cut off, a black frame, a jump. Fix, then preview again.
4. After you build or change a cut (a highlight, a tighter edit, reordered shots), look at EVERY cut before you say it is done: look_at_footage { cuts: true } shows the frames before and after each one and says where a sentence or loud sound is cut. Each cut needs a reason (the thought ends, the action carries over, the music turns): fix one that has none.
5. Fix what "subjects", "safeZones" and "pacing" list, unless it is on purpose (the person asked, or a montage).
6. In a project made from a template, the person's footage goes in its slots (read_project "slots", cutroom.fillSlots), never on top of them.
7. Report what you changed (which clips, at what times), which style defaults you assumed, and anything you are unsure of.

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
