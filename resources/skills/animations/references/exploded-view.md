# An exploded view

Parts float apart, labels appear, they come back together. The module (make_animation "code"):

```tsx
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
```

With props: { labels: ["ATmega328P", "USB-B port", "Power jack", "Headers"] } and assets: ["media/arduino-uno.glb"].

Match each label to a real part: modelParts gives the mesh names; pick parts by name.
