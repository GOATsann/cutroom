/**
 * The make_animation tool's description: what a caller cannot go without (what the tool does, the
 * imports the player answers, the rules that make a render fail or come out empty, the license). The
 * craft (layout, the 3D kit in full, labels, a worked example) is the skill resources/skills/animations.
 * Kept in step with the recipe player (src/renderer/anim/) and its kit; a unit test checks that the
 * names it promises exist.
 */
export const ANIMATION_GUIDE = `Make an animation (motion graphics, a 3D explainer, animated text or shapes) as a NEW clip over the footage. You write the code: a Remotion component in TypeScript/JSX, the DEFAULT export of a module. A placeholder clip lands at once (on a new video track above the others unless you give "track"), it renders in the background (the person sees progress in Tasks), and the render replaces the placeholder in place, as one undo step under your name. Never bake footage into an animation: to move or zoom the person's own clip, use keyframes on it (run_script with cutroom.animate).

Before you write one, open_skill({ name: "animations" }): layout and readable text over footage, the 3D kit in full, labels on a model and a worked example. The rules a render depends on:
- Imports allowed: "react", "remotion" (useCurrentFrame, useVideoConfig, interpolate, spring, Easing, Sequence, Series, AbsoluteFill, Img, random), "three", "@remotion/three" (ThreeCanvas), "@react-three/fiber" (useThree), and "cutroom" (the 3D kit: Scene3D, useModel, useAsset, fitModel, modelParts, explode, toScreen). Nothing else: no network, files, fetch, timers or workers.
- Time is FRAMES: const frame = useCurrentFrame() (0 to durationInFrames - 1) and const { fps, width, height, durationInFrames } = useVideoConfig(). Every value must come from frame (interpolate, spring). Never use Date, performance.now, requestAnimationFrame, setTimeout, CSS animations or transitions, R3F useFrame, or Math.random (use random("seed")). Any frame may be drawn alone, in any order.
- Size: the composition is width x height pixels (default: the project's size, e.g. 1080x1920 for 9:16). Lay out in those pixels.
- See-through (transparent: true, the default): leave the background EMPTY, so the footage shows through. No background color on AbsoluteFill, no scene.background, no full-frame planes. Use transparent: false only for a full-screen card.
- Editable values go in "props" (every on-screen text, numbers people may want to change). The component receives them as its props: export default function Animation({ title, labels }) { ... }. People edit them in "Edit animation" without new code.
- Project files (3D models, pictures): list their paths in "assets" (cutroom.animationAssets() in run_script lists the GLB, glTF, STL and pictures in the project folder); then useModel('media/board.glb') gives the model, loaded before frame 0, and useAsset('media/logo.png') a picture's address for <Img>. A <Scene3D camera={{ position, lookAt, fov }}> has no lights until you add them.

CHECK YOUR WORK: wait_for_animation(clip) waits for the render; when it is done (read_project shows the clip's animation.status "rendered"), use render_preview on its time range to look at a few frames, then fix with this tool's "clip" (an edit renders again).

LICENSE: animations are drawn by Remotion, which is part of Cutroom but not under Cutroom's Apache-2.0 license; it is free for individuals and small teams under the Remotion License, and other organizations should check https://www.remotion.dev/docs/license before they use animations.`;
