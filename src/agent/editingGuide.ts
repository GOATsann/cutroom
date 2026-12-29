/**
 * Good editing practice for Claude, for every user, in two tiers:
 * - UNIVERSAL CRAFT: right for almost any edit (never cover the subject, readable text, no flash frames,
 *   clean audio, look before reporting).
 * - STYLE DEFAULTS that depend on the video (hook timing, cut density, music, caption style): the
 *   person's words and the template's notes for Claude first; else inferred from the project (Made for,
 *   shape, length, kind of footage), and Claude SAYS which defaults it assumed so the person can correct them.
 * Two parts: a short section of the chat's system prompt (below), and the full guide, which is the
 * skill resources/skills/cutroom-editing. Tests hold both to a size.
 */

/** In the chat's system prompt: short, the rules that matter on every edit. */
export const EDITING_GUIDE_PROMPT = `Editing practice (the short rules; the skill cutroom-editing has the full guide, open it before you edit footage).
Universal craft, for any edit:
- Never put text, captions, titles, stickers or pictures-in-picture over the subject: faces, hands doing the demo, the product or board shown, the action. Use empty space (sky, wall, table edge) inside the safe zones; one text block at a time, titles and captions never overlapping; an outline or box for contrast; readable on a phone; on screen long enough to read (about 3 words a second, at least 1 s, longer with numbers).
- No flash frames (slivers under a quarter second, 1 to 2 frame black gaps), no cut mid-word, no clipped or jumping sound; voice clear over music.
- run_script and render_preview list problems under "subjects" (text over a face, with a clearSpot call) and "pacing" (flash frames, black flashes, short text, cuts nearly on the beat, repeated shots, mid-word cuts, sound cuts that pop, each with a fix.call): fix them unless they are on purpose. The face check sees faces only: look at the pictures for hands, products and the action yourself.
- read_project first; look_at_footage before you choose takes, moments, B-roll or a cover frame (wide, then closer); small undoable steps; after edits render_preview the changed moments and LOOK before you report; after you build or change a cut, look at every cut (look_at_footage { cuts: true }) before you say it is done, and fix a cut that has no reason; say what changed and what you are unsure of.
Style defaults depend on the video: hook timing, cut density, music and caption style follow the person's words and the template notes first. When nothing says, infer from the project (Made for, shape, length; talking head, tutorial, montage or story) and SAY which defaults you assumed so the person can correct them. Short-form rules (the payoff in the first seconds, tight cuts, big captions) are only for short vertical videos; ask when a choice is a matter of taste.`;
