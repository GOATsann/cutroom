---
name: animations
description: >-
  Motion graphics and 3D explainers that render right and read well over footage. Open it before you write or change an
  animation with make_animation (animated text or shapes, a 3D explainer, labels on a model). Frame-based timing, size
  and readable text, see-through backgrounds, the 3D kit (Scene3D, useModel, fitModel, modelParts, explode, toScreen),
  labels, a worked exploded view, and how to check the render.
---

# Animations in Cutroom

make_animation makes an animation (motion graphics, a 3D explainer, animated text or shapes) as a NEW clip over the footage. You write the code: a Remotion component in TypeScript/JSX, the DEFAULT export of a module. A placeholder clip lands at once (on a new video track above the others unless you give "track"), it renders in the background (the person sees progress in Tasks), and the render replaces the placeholder in place, as one undo step under your name. Never bake footage into an animation: to move or zoom the person's own clip, use keyframes on it (run_script with cutroom.animate).

For an animated title, caption or hook text, an arrow, a circle, a box, an underline, a highlight or a number that counts up, prefer cutroom.setTextAnimation, cutroom.addShape and cutroom.addCounter in run_script: they draw the same in the preview and the export.

## The code
- Imports allowed: "react", "remotion" (useCurrentFrame, useVideoConfig, interpolate, spring, Easing, Sequence, Series, AbsoluteFill, Img, random), "three", "@remotion/three" (ThreeCanvas), "@react-three/fiber" (useThree), and "cutroom" (below). Nothing else: no network, files, fetch, timers or workers.
- Time is FRAMES: const frame = useCurrentFrame() (0 to durationInFrames - 1) and const { fps, width, height, durationInFrames } = useVideoConfig(). Every value must come from frame (interpolate(frame, [a, b], [from, to], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp', easing: Easing.inOut(Easing.cubic) }), spring({ frame, fps, config: { damping: 200 } })). Never use Date, performance.now, requestAnimationFrame, setTimeout, CSS animations or transitions, R3F useFrame, or Math.random (use random("seed")). Any frame may be drawn alone, in any order.
- Size: the composition is width x height pixels (default: the project's size, e.g. 1080x1920 for 9:16). Lay out in those pixels; keep text inside the middle 90% (safe area) and large enough to read on a phone (body text at least 3.5% of the frame's height, titles 6 to 8%).
- See-through (transparent: true, the default): leave the background EMPTY, so the footage shows through. No background color on AbsoluteFill, no scene.background, no full-frame planes. Make text readable over any footage: bold, white or a bright color, with a dark outline or shadow (textShadow / WebkitTextStroke) or a small rounded box behind it. Use transparent: false only for a full-screen card.
- Editable values go in "props" (every on-screen text, numbers people may want to change). The component receives them as its props: export default function Animation({ title, labels }) { ... }. People edit them in "Edit animation" without new code.
- Plain HTML and CSS draw text and shapes (flexbox, absolute positions, transforms, border-radius, gradients, box shadows). Use system fonts (font-family: "Inter, system-ui, sans-serif").

## 3D (three.js)
- import { Scene3D, useModel, fitModel, modelParts, explode, toScreen } from 'cutroom'.
- <Scene3D camera={{ position: [x, y, z], lookAt: [0, 0, 0], fov: 35 }}>...react-three-fiber children...</Scene3D> fills the frame, see-through where nothing is drawn. Add lights yourself: <ambientLight intensity={0.6} /> and <directionalLight position={[3, 5, 4]} intensity={1.2} />. The camera spec may change with frame (an orbit, a push-in).
- Project models: list their paths in "assets" (cutroom.animationAssets() in run_script lists the GLB, glTF, STL and pictures in the project folder), then const model = useModel('media/board.glb') gives a fresh copy, loaded before frame 0. const parts = useMemo(() => modelParts(fitModel(model, 3)), [model]): fitModel centres it and scales its largest side to 3 units; modelParts gives each mesh with its name, center, direction (out from the model's middle) and size. explode(parts, amount) moves every part amount units along its direction (0 puts them back; an optional spread(part, i) => factor). Draw it with <primitive object={model} />. A model made of ONE mesh cannot come apart: say so and animate it whole.
- Labels: draw them as HTML text OVER the Scene3D (a sibling inside AbsoluteFill, after it), placed with toScreen(point, camera, width, height) -> { x, y } using the SAME camera spec, with point = a part's center plus direction * the current explode amount. Draw a thin line from the text to the point.
- STL files have no colors: give them a material (traverse and set mesh.material). Pictures: <Img src={useAsset('media/logo.png')} /> (useAsset comes from 'cutroom' too).

## A worked example
open_skill({ name: "animations", file: "references/exploded-view.md" }) has a whole module: parts float apart, labels appear, they come back together. Start from it for any 3D explainer. Match each label to a real part: modelParts gives the mesh names; pick parts by name.

## Check your work
1. After make_animation, call wait_for_animation(clip): it waits until the render lands, or fails with the error. Never retry render_preview to wait for a render.
2. When the render is done (read_project shows the clip's animation.status "rendered"), use render_preview on its time range to look at a few frames.
3. Fix with make_animation's "clip" (an edit renders again). Send only what changes; props are merged.

## License
Animations are drawn by Remotion, which is part of Cutroom but not under Cutroom's Apache-2.0 license; it is free for individuals and small teams under the Remotion License, and other organizations should check https://www.remotion.dev/docs/license before they use animations.
