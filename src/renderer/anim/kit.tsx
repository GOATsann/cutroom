import { useLayoutEffect, useMemo, type ReactNode } from 'react';
import { useVideoConfig } from 'remotion';
import { ThreeCanvas } from '@remotion/three';
import { useThree } from '@react-three/fiber';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';

/**
 * The `cutroom` module a recipe imports: the project files it named, loaded before frame 0,
 * and small helpers that make 3D explainers (an exploded view with labels) easy to get right.
 * Every value comes from the frame number, so each frame is drawn the same way every time.
 */

/**
 * Where the page reads a project file: "asset/" next to the page itself. In this app that is
 * cutroom-anim://player/asset/ (src/main/animation/protocol.ts, ANIM_ASSET_BASE); on a render machine
 * the worker serves the same page and files from its own loopback address.
 */
export const ASSET_BASE = typeof location !== 'undefined' && /^(cutroom-anim|http):/.test(location.protocol) ? new URL('asset/', location.href).href : 'cutroom-anim://player/asset/';

export interface Loaded {
  models: Map<string, THREE.Object3D>;
  urls: Map<string, string>;
}

const assetUrl = (path: string) => ASSET_BASE + path.split('/').map(encodeURIComponent).join('/');

/** Load every model the recipe named (GLB, glTF, STL); pictures are loaded by <Img> when drawn. */
export async function preloadAssets(paths: readonly string[]): Promise<Loaded> {
  const models = new Map<string, THREE.Object3D>();
  const urls = new Map<string, string>();
  for (const path of paths) {
    const url = assetUrl(path);
    urls.set(path, url);
    const ext = path.slice(path.lastIndexOf('.')).toLowerCase();
    try {
      if (ext === '.glb' || ext === '.gltf') {
        const gltf = await new GLTFLoader().loadAsync(url);
        models.set(path, gltf.scene);
      } else if (ext === '.stl') {
        const geometry = await new STLLoader().loadAsync(url);
        geometry.computeVertexNormals();
        const group = new THREE.Group();
        group.add(new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color: 0x9aa4b2, metalness: 0.2, roughness: 0.6 })));
        models.set(path, group);
      }
    } catch (e) {
      throw new Error(`"${path}" could not be loaded as a 3D model: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { models, urls };
}

/** Where a camera looks from, where to, and its field of view (degrees). */
export interface CameraSpec {
  position: [number, number, number];
  lookAt?: [number, number, number];
  fov?: number;
}

export interface ModelPart {
  object: THREE.Object3D;
  name: string;
  /** World position of the part's middle, after fitModel. */
  center: [number, number, number];
  /** Unit direction from the model's middle to the part's middle (where it moves in an exploded view). */
  direction: [number, number, number];
  size: [number, number, number];
  /** Its own position before any explode. */
  basePosition: [number, number, number];
}

function perspective(spec: CameraSpec, width: number, height: number): THREE.PerspectiveCamera {
  const cam = new THREE.PerspectiveCamera(spec.fov ?? 35, width / height, 0.01, 1000);
  cam.position.set(...spec.position);
  cam.lookAt(new THREE.Vector3(...(spec.lookAt ?? [0, 0, 0])));
  cam.updateMatrixWorld(true);
  cam.updateProjectionMatrix();
  return cam;
}

export function makeKit(loaded: Loaded) {
  const model = (path: string) => {
    const m = loaded.models.get(path);
    if (!m) throw new Error(`"${path}" is not one of this animation's models. Name it in assets, and use a GLB, glTF or STL file.`);
    return m;
  };

  /** A fresh copy of a model the recipe named in assets (loaded before frame 0). */
  function useModel(path: string): THREE.Object3D {
    const src = model(path);
    return useMemo(() => src.clone(true), [src]);
  }

  /** The URL of a picture the recipe named in assets, for <Img src={...} />. */
  function useAsset(path: string): string {
    const url = loaded.urls.get(path);
    if (!url) throw new Error(`"${path}" is not one of this animation's files. Name it in assets.`);
    return url;
  }

  /** Centre a model on the origin and scale it so its largest side is `size` units. Returns it. */
  function fitModel<T extends THREE.Object3D>(obj: T, size = 2): T {
    obj.position.set(0, 0, 0);
    obj.scale.setScalar(1);
    obj.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(obj);
    const dims = box.getSize(new THREE.Vector3());
    const s = size / Math.max(dims.x, dims.y, dims.z, 1e-6);
    const c = box.getCenter(new THREE.Vector3());
    obj.scale.setScalar(s);
    obj.position.copy(c).multiplyScalar(-s);
    obj.updateMatrixWorld(true);
    return obj;
  }

  /** The model's meshes as parts, each with the direction it moves in an exploded view. */
  function modelParts(obj: THREE.Object3D): ModelPart[] {
    obj.updateMatrixWorld(true);
    const middle = new THREE.Box3().setFromObject(obj).getCenter(new THREE.Vector3());
    const parts: ModelPart[] = [];
    obj.traverse((o) => {
      if (!(o as THREE.Mesh).isMesh) return;
      const box = new THREE.Box3().setFromObject(o);
      const c = box.getCenter(new THREE.Vector3());
      const dir = c.clone().sub(middle);
      if (dir.lengthSq() < 1e-10) dir.set(0, 1, 0);
      dir.normalize();
      parts.push({
        object: o,
        name: o.name || `Part ${parts.length + 1}`,
        center: c.toArray() as [number, number, number],
        direction: dir.toArray() as [number, number, number],
        size: box.getSize(new THREE.Vector3()).toArray() as [number, number, number],
        basePosition: o.position.toArray() as [number, number, number],
      });
    });
    return parts;
  }

  /**
   * Move each part `amount` world units out along its direction (0 puts it back), times its own
   * `spread` when given (spread(part, index) => factor). Set from the base each call, so any frame is exact.
   */
  function explode(parts: readonly ModelPart[], amount: number, spread?: (p: ModelPart, i: number) => number): void {
    parts.forEach((p, i) => {
      const o = p.object;
      o.position.fromArray(p.basePosition);
      const k = amount * (spread ? spread(p, i) : 1);
      if (!k || !o.parent) return;
      o.parent.updateMatrixWorld(true);
      const from = new THREE.Vector3(...p.center);
      const to = from.clone().addScaledVector(new THREE.Vector3(...p.direction), k);
      o.parent.worldToLocal(from);
      o.parent.worldToLocal(to);
      o.position.add(to.sub(from));
    });
  }

  /** Where a 3D point shows on the frame (pixels), for labels drawn as normal text over the scene. */
  function toScreen(point: [number, number, number], camera: CameraSpec, width: number, height: number): { x: number; y: number; visible: boolean } {
    const v = new THREE.Vector3(...point).project(perspective(camera, width, height));
    return { x: ((v.x + 1) / 2) * width, y: ((1 - v.y) / 2) * height, visible: v.z > -1 && v.z < 1 };
  }

  /** Puts the scene's camera where the spec says, on every frame. */
  function CameraRig({ spec }: { spec: CameraSpec }) {
    const cam = useThree((s) => s.camera) as THREE.PerspectiveCamera;
    useLayoutEffect(() => {
      cam.fov = spec.fov ?? 35;
      cam.position.set(...spec.position);
      cam.lookAt(new THREE.Vector3(...(spec.lookAt ?? [0, 0, 0])));
      cam.updateProjectionMatrix();
      cam.updateMatrixWorld(true);
    });
    return null;
  }

  /**
   * A 3D scene the size of the animation, see-through where nothing is drawn, with the camera at
   * `camera` (the same spec toScreen takes, so labels line up). Children are react-three-fiber
   * elements (<ambientLight />, <primitive object={model} />, <mesh>...).
   */
  function Scene3D({ camera, children }: { camera: CameraSpec; children?: ReactNode }) {
    const { width, height } = useVideoConfig();
    return (
      <ThreeCanvas width={width} height={height} gl={{ alpha: true, antialias: true, preserveDrawingBuffer: true }} camera={{ fov: camera.fov ?? 35, near: 0.01, far: 1000, position: camera.position }} style={{ position: 'absolute', inset: 0 }}>
        <CameraRig spec={camera} />
        {children}
      </ThreeCanvas>
    );
  }

  return { useModel, useAsset, fitModel, modelParts, explode, toScreen, Scene3D };
}
