# Sound effects bundled with Cutroom

The files in `resources/sfx/` are all CC0 1.0 (public domain dedication,
https://creativecommons.org/publicdomain/zero/1.0/). Cutroom's own mixes and synthesized sounds
are released under CC0 1.0 too. Credit is not required; Kenney is credited here because the
packs ask for it kindly.

Kenney's packs were downloaded from kenney.nl on 2026-12-17; each pack's `License.txt` says
"License: (Creative Commons Zero, CC0)". Packs used: "Digital Audio" 1.0, "Impact Sounds" 1.0,
"Interface Sounds" 1.0, "RPG Audio" 1.0, "Sci-fi Sounds" 1.0 and "UI Audio" 1.0. No other
source (no freesound.org file) is used.

On 2026-12-18 every file was rebuilt with `scripts/make-sfx.mjs`, which holds each recipe:
the sources below layered and filtered, high-passed at 20 Hz (no DC offset), trimmed (the sound
starts within 2 ms), faded out, matched in loudness (the loudest 400 ms at -16 LUFS, within 0.7 dB;
three exceptions are quieter: tick -18.4, camera-shutter -18.8 and typing -19.1 LUFS, all clicks
whose peaks already reach the limit) and peak-limited to -1 dBTP, and
encoded as Ogg Vorbis (libvorbis q5, mono, 48 kHz; the script needs an ffmpeg with libvorbis). "Synthesized" means made with ffmpeg's own
sources (aevalsrc, anoisesrc, sine), with no recording in it. The recipes are in
`scripts/make-sfx.mjs`.

| File | Source | License |
|---|---|---|
| bell.ogg | Kenney, "Impact Sounds", impactBell_heavy_000.ogg, processed | CC0 1.0 |
| bleep.ogg | Synthesized for Cutroom: a 1 kHz sine, 1 s | CC0 1.0 |
| blip.ogg | Synthesized for Cutroom: two soft-clipped sine notes (988 Hz, 1480 Hz) with a short echo | CC0 1.0 |
| boom.ogg | Kenney, "Sci-fi Sounds", lowFrequency_explosion_000.ogg, processed | CC0 1.0 |
| camera-shutter.ogg | Made for Cutroom: Kenney "UI Audio" mouseclick1.ogg and mouserelease1.ogg with synthesized noise bursts, compressed, a small room | CC0 1.0 |
| click.ogg | Made for Cutroom: Kenney "Interface Sounds" click_002.ogg and "UI Audio" click3.ogg with a synthesized 170 Hz body and a small room | CC0 1.0 |
| coins.ogg | Kenney, "RPG Audio", handleCoins.ogg, compressed | CC0 1.0 |
| ding.ogg | Made for Cutroom: a synthesized bell (1320 Hz with its 2.76x and 5.4x partials) over Kenney "Interface Sounds" confirmation_001.ogg | CC0 1.0 |
| error.ogg | Kenney, "Interface Sounds", error_006.ogg, processed | CC0 1.0 |
| explosion.ogg | Kenney, "Sci-fi Sounds", explosionCrunch_000.ogg, processed | CC0 1.0 |
| glass.ogg | Kenney, "Impact Sounds", impactGlass_medium_000.ogg, gently compressed | CC0 1.0 |
| glitch.ogg | Made for Cutroom: synthesized stutter (28 ms slices of square tones, noise and gaps, bit-crushed) over Kenney "Sci-fi Sounds" computerNoise_000.ogg | CC0 1.0 |
| impact.ogg | Made for Cutroom: Kenney "Impact Sounds" impactPunch_heavy_000.ogg with a synthesized sub thump (58 Hz falling to 42 Hz) | CC0 1.0 |
| laser.ogg | Kenney, "Digital Audio", laser1.ogg, processed | CC0 1.0 |
| notification.ogg | Kenney, "Digital Audio", twoTone1.ogg, processed | CC0 1.0 |
| page-turn.ogg | Kenney, "RPG Audio", bookFlip1.ogg, compressed | CC0 1.0 |
| pop.ogg | Made for Cutroom: a synthesized mouth pop (a sine falling from 950 Hz to 230 Hz) with a click and Kenney "Interface Sounds" drop_002.ogg under it | CC0 1.0 |
| power-up.ogg | Kenney, "Digital Audio", powerUp1.ogg, processed | CC0 1.0 |
| riser.ogg | Synthesized for Cutroom: a rising sine sweep (180 Hz to 1.5 kHz) over noise that opens up, 1.85 s | CC0 1.0 |
| swish.ogg | Kenney, "RPG Audio", drawKnife1.ogg, processed | CC0 1.0 |
| swoosh.ogg | Synthesized for Cutroom: band-passed white noise under a swell, 0.43 s | CC0 1.0 |
| tick.ogg | Made for Cutroom: a synthesized wood-block knock (1150, 2300 and 3570 Hz) with a click, Kenney "Impact Sounds" impactWood_light_002.ogg and a small room | CC0 1.0 |
| toggle.ogg | Made for Cutroom: Kenney "Interface Sounds" toggle_001.ogg and "UI Audio" switch2.ogg 50 ms later, with a short echo | CC0 1.0 |
| typing.ogg | Made for Cutroom: Kenney "UI Audio" click1.ogg to click5.ogg at uneven times, compressed, a small room | CC0 1.0 |
| whoosh.ogg | Synthesized for Cutroom: band-passed pink noise under a swell, 0.85 s | CC0 1.0 |
| zap.ogg | Kenney, "Digital Audio", zap1.ogg, processed | CC0 1.0 |

26 files, about 260 KB in all. "Processed" means the common steps above (trim, fade, loudness,
peak limit, re-encode) and nothing else.

Not bundled: an RNNoise model for ffmpeg's `arnndn`. Enhance voice uses `afftdn` (built into
ffmpeg), so no model file is needed.
