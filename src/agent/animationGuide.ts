/**
 * How to write an animation for Cutroom: the make_animation tool's description, so every
 * agent (the chat and outside agents) has it when it decides to make one. Kept in step with the
 * recipe player (src/renderer/anim/) and its kit; a unit test checks the names it promises exist.
 */
export const ANIMATION_GUIDE = `Make an animation (motion graphics, a 3D explainer, animated text or shapes) as a NEW clip over the footage. You write the code: a Remotion component in TypeScript/JSX, the DEFAULT export of a module. A placeholder clip lands at once (on a new video track above the others unless you give "track"), it renders in the background (the person sees progress in Tasks), and the render replaces the placeholder in place, as one undo step under your name. Never bake footage into an animation: to move or zoom the person's own clip, use keyframes on it (run_script with cutroom.animate).

THE CODE
- Imports allowed: "react", "remotion" (useCurrentFrame, useVideoConfig, interpolate, spring, Easing, Sequence, Series, AbsoluteFill, Img, random), "three", "@remotion/three" (ThreeCanvas), "@react-three/fiber" (useThree), and "cutroom" (below). Nothing else: no network, files, fetch, timers or workers.
- Time is FRAMES: const frame = useCurrentFrame() (0 to durationInFrames - 1) and const { fps, width, height, durationInFrames } = useVideoConfig(). Every value must come from frame (interpolate(frame, [a, b], [from, to], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp', easing: Easing.inOut(Easing.cubic) }), spring({ frame, fps, config: { damping: 200 } })). Never use Date, performance.now, requestAnimationFrame, setTimeout, CSS animations or transitions, R3F useFrame, or Math.random (use random("seed")). Any frame may be drawn alone, in any order.
- Size: the composition is width x height pixels (default: the project's size, e.g. 1080x1920 for 9:16). Lay out in those pixels; keep text inside the middle 90% (safe area) and large enough to read on a phone (body text at least 3.5% of the frame's height, titles 6 to 8%).
- See-through (transparent: true, the default): leave the background EMPTY, so the footage shows through. No background color on AbsoluteFill, no scene.background, no full-frame planes. Make text readable over any footage: bold, white or a bright color, with a dark outline or shadow (textShadow / WebkitTextStroke) or a small rounded box behind it. Use transparent: false only for a full-screen card.
- Editable values go in "props" (every on-screen text, numbers people may want to change). The component receives them as its props: export default function Animation({ title, labels }) { ... }. People edit them in "Edit animation" without new code.
- Plain HTML and CSS draw text and shapes (flexbox, absolute positions, transforms, border-radius, gradients, box shadows). Use system fonts (font-family: "Inter, system-ui, sans-serif").

3D (three.js)
- import { Scene3D, useModel, fitModel, modelParts, explode, toScreen } from 'cutroom'.
- <Scene3D camera={{ position: [x, y, z], lookAt: [0, 0, 0], fov: 35 }}>...react-three-fiber children...</Scene3D> fills the frame, see-through where nothing is drawn. Add lights yourself: <ambientLight intensity={0.6} /> and <directionalLight position={[3, 5, 4]} intensity={1.2} />. The camera spec may change with frame (an orbit, a push-in).
- Project models: list their paths in "assets" (cutroom.animationAssets() in run_script lists the GLB, glTF, STL and pictures in the project folder), then const model = useModel('media/board.glb') gives a fresh copy, loaded before frame 0. const parts = useMemo(() => modelParts(fitModel(model, 3)), [model]): fitModel centres it and scales its largest side to 3 units; modelParts gives each mesh with its name, center, direction (out from the model's middle) and size. explode(parts, amount) moves every part amount units along its direction (0 puts them back; an optional spread(part, i) => factor). Draw it with <primitive object={model} />. A model made of ONE mesh cannot come apart: say so and animate it whole.
- Labels: draw them as HTML text OVER the Scene3D (a sibling inside AbsoluteFill, after it), placed with toScreen(point, camera, width, height) -> { x, y } using the SAME camera spec, with point = a part's center plus direction * the current explode amount. Draw a thin line from the text to the point.
- STL files have no colors: give them a material (traverse and set mesh.material). Pictures: <Img src={useAsset('media/logo.png')} />.

EXAMPLE (an exploded view: parts float apart, labels appear, they come back together)
import { AbsoluteFill, interpolate, Easing, useCurrentFrame, useVideoConfig } from 'remotion';
import { useMemo } from 'react';
import { Scene3D, useModel, fitModel, modelParts, explode, toScreen } from 'cutroom';
export default function Animation({ labels }: { labels: string[] }) {
  const frame = useCurrentFrame();
  const { width, height, durationInFrames: d } = useVideoConfig();
  const model = useModel('media/arduino-uno.glb');
  const parts = useMemo(() => modelParts(fitModel(model, 3)), [model]);
  const ease = Easing.inOut(Easing.cubic);
  const out = interpolate(frame, [15, 60], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp', easing: ease });
  const back = interpolate(frame, [d - 50, d - 10], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp', easing: ease });
  const amount = 1.2 * (out - back);
  explode(parts, amount, (_p, i) => 0.6 + (i % 3) * 0.2);
  const camera = { position: [3.2 * Math.sin(frame / 120), 2.4, 3.2 * Math.cos(frame / 120)] as [number, number, number], lookAt: [0, 0, 0] as [number, number, number], fov: 35 };
  const show = interpolate(frame, [55, 70, d - 60, d - 48], [0, 1, 1, 0], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  return (
    <AbsoluteFill>
      <Scene3D camera={camera}>
        <ambientLight intensity={0.7} />
        <directionalLight position={[3, 5, 4]} intensity={1.3} />
        <primitive object={model} />
      </Scene3D>
      {parts.slice(0, labels.length).map((p, i) => {
        const k = amount * (0.6 + (i % 3) * 0.2);
        const at = toScreen([p.center[0] + p.direction[0] * k, p.center[1] + p.direction[1] * k, p.center[2] + p.direction[2] * k], camera, width, height);
        return <div key={i} style={{ position: 'absolute', left: at.x, top: at.y, transform: 'translate(-50%, -140%)', opacity: show, color: 'white', font: '700 44px Inter, system-ui, sans-serif', textShadow: '0 2px 8px rgba(0,0,0,0.9)', whiteSpace: 'nowrap' }}>{labels[i]}</div>;
      })}
    </AbsoluteFill>
  );
}
(with props: { labels: ["ATmega328P", "USB-B port", "Power jack", "Headers"] } and assets: ["media/arduino-uno.glb"]). Match each label to a real part: modelParts gives the mesh names; pick parts by name.

CHECK YOUR WORK: when the render is done (read_project shows the clip's animation.status "rendered"), use render_preview on its time range to look at a few frames, then fix with this tool's "clip" (an edit renders again).

LICENSE: animations are drawn by Remotion, which is part of Cutroom but not under Cutroom's Apache-2.0 license; it is free for individuals and small teams under the Remotion License, and other organizations should check https://www.remotion.dev/docs/license before they use animations.`;
