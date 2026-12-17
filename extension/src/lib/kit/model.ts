/**
 * A kit model: a three.js group whose objects are filed under part names, plus what moves and what each stage does.
 * Prefabs (prefabs/*.ts) and builds (assembled part by part) both produce one with `ModelBuilder`.
 */
import * as THREE from 'three';

export type Updater = (dt: number, t: number) => void;

export interface KitModel {
  readonly root: THREE.Group;
  /** Part name -> its objects (meshes or groups). */
  readonly parts: ReadonlyMap<string, readonly THREE.Object3D[]>;
  readonly steps: readonly string[];
  setStep(name: string): boolean;
  update(dt: number, t: number): void;
  /** Where a part's label points, in world space (null: no such part). */
  anchor(name: string, target: THREE.Vector3): THREE.Vector3 | null;
}

export interface PlaceOptions {
  at?: readonly [number, number, number];
  rotate?: readonly [number, number, number];          // degrees
  scale?: number | readonly [number, number, number];
  parent?: THREE.Object3D;
}

const DEG = Math.PI / 180;
const scratchBox = new THREE.Box3();

export function place<T extends THREE.Object3D>(object: T, options: PlaceOptions = {}): T {
  if (options.at) object.position.set(...options.at);
  if (options.rotate) object.rotation.set(options.rotate[0] * DEG, options.rotate[1] * DEG, options.rotate[2] * DEG);
  if (options.scale !== undefined) {
    if (typeof options.scale === 'number') object.scale.setScalar(options.scale);
    else object.scale.set(...options.scale);
  }
  return object;
}

export class ModelBuilder {
  readonly root = new THREE.Group();
  private readonly partMap = new Map<string, THREE.Object3D[]>();
  private readonly anchors = new Map<string, THREE.Object3D>();
  private readonly updaters: Updater[] = [];
  private stepNames: readonly string[] = [];
  private stepHandler: ((name: string) => void) | null = null;

  /** A mesh filed under `part` (null: structure that belongs to no named part). Its material is its own. */
  mesh(part: string | null, geometry: THREE.BufferGeometry, material: THREE.Material,
    options: PlaceOptions = {}): THREE.Mesh {
    const mesh = place(new THREE.Mesh(geometry, material), options);
    (options.parent ?? this.root).add(mesh);
    if (part) this.tag(part, mesh);
    return mesh;
  }

  group(part: string | null, options: PlaceOptions = {}): THREE.Group {
    const group = place(new THREE.Group(), options);
    (options.parent ?? this.root).add(group);
    if (part) this.tag(part, group);
    return group;
  }

  /** File an existing object under a part (an object may belong to several parts). */
  tag(part: string, object: THREE.Object3D): void {
    const list = this.partMap.get(part) ?? [];
    list.push(object);
    this.partMap.set(part, list);
  }

  /** Point the part's label here instead of at the center of its objects. */
  anchorAt(part: string, object: THREE.Object3D): void {
    this.anchors.set(part, object);
  }

  every(update: Updater): void {
    this.updaters.push(update);
  }

  stages(names: readonly string[], onStep: (name: string) => void): void {
    this.stepNames = names;
    this.stepHandler = onStep;
  }

  done(): KitModel {
    const root = this.root;
    const parts = this.partMap;
    const anchors = this.anchors;
    const updaters = [...this.updaters];
    const steps = this.stepNames;
    const onStep = this.stepHandler;
    // Every mesh owns its material: lighting one part up must not light another.
    const seen = new Set<THREE.Material>();
    root.traverse((object) => {
      const mesh = object as THREE.Mesh;
      if (!mesh.isMesh) return;
      const own = (m: THREE.Material): THREE.Material => {
        if (!seen.has(m)) {
          seen.add(m);
          return m;
        }
        const copy = m.clone();
        copy.userData = { ...m.userData };
        return copy;
      };
      mesh.material = Array.isArray(mesh.material) ? mesh.material.map(own) : own(mesh.material);
    });
    return {
      root,
      parts,
      steps,
      setStep(name) {
        if (!onStep || !steps.includes(name)) return false;
        onStep(name);
        return true;
      },
      update(dt, t) {
        for (const update of updaters) update(dt, t);
      },
      anchor(name, target) {
        const fixed = anchors.get(name);
        if (fixed) return fixed.getWorldPosition(target);
        const objects = parts.get(name);
        if (!objects?.length) return null;
        scratchBox.makeEmpty();
        for (const object of objects) scratchBox.expandByObject(object);
        return scratchBox.isEmpty() ? objects[0]!.getWorldPosition(target) : scratchBox.getCenter(target);
      },
    };
  }
}

/** Smooth 0..1 ease. */
export function smooth(x: number): number {
  const t = Math.min(Math.max(x, 0), 1);
  return t * t * (3 - 2 * t);
}

/** Vertex colors by height: bands for gas giants, layers for rocks (no textures, so it works anywhere). */
export function bandColors(geometry: THREE.BufferGeometry, colorAt: (y: number) => number): THREE.BufferGeometry {
  const position = geometry.attributes.position as THREE.BufferAttribute;
  geometry.computeBoundingBox();
  const { min, max } = geometry.boundingBox!;
  const colors = new Float32Array(position.count * 3);
  const color = new THREE.Color();
  for (let i = 0; i < position.count; i += 1) {
    const y = (position.getY(i) - min.y) / Math.max(max.y - min.y, 1e-6);
    color.setHex(colorAt(y)).toArray(colors, i * 3);
  }
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return geometry;
}
