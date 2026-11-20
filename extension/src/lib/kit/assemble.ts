/**
 * Putting models on screen: builds assembled part by part (with their motions), and the spotlight that lights up a
 * named part, dims the rest and numbers its label.
 */
import * as THREE from 'three';

import type { PartSpec } from '../protocol.gen';
import { material, surface } from './materials';
import { type KitModel, ModelBuilder, place } from './model';
import { curveThrough, isShapeName, shapeGeometry } from './shapes';

const TAU = Math.PI * 2;
const AXES = { x: new THREE.Vector3(1, 0, 0), y: new THREE.Vector3(0, 1, 0), z: new THREE.Vector3(0, 0, 1) };
const MAX_BUILD_PARTS = 40;

type Motion = NonNullable<PartSpec['motion']>;

/** Per-frame motion of one part, relative to where it was placed. */
function motionUpdater(object: THREE.Object3D, motion: Motion, spec: PartSpec): (dt: number, t: number) => void {
  const axis = AXES[motion.axis ?? 'y'];
  const speed = motion.speed ?? 1;
  const amount = motion.amount ?? 0.5;
  const phase = TAU * (motion.phase ?? 0);
  const base = object.position.clone();
  const baseScale = object.scale.clone();
  const localAxis = axis.clone().applyQuaternion(object.quaternion);
  switch (motion.type) {
    case 'spin':
      object.rotateOnAxis(axis, phase);
      return (dt) => object.rotateOnAxis(axis, TAU * speed * 0.5 * dt);
    case 'oscillate':
      return (_dt, t) => object.position.copy(base)
        .addScaledVector(localAxis, Math.sin(TAU * speed * 0.5 * t + phase) * amount);
    case 'swing': {                      // rocks about its own axis, like a pendulum hung from its origin
      const rest = object.quaternion.clone();
      const turn = new THREE.Quaternion();
      return (_dt, t) => {
        turn.setFromAxisAngle(axis, Math.sin(TAU * speed * 0.5 * t + phase) * amount);
        object.quaternion.copy(rest).multiply(turn);
      };
    }
    case 'orbit': {
      const radius = amount > 0 ? amount : Math.max(base.length(), 0.5);
      const u = Math.abs(axis.y) > 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0);
      const v = new THREE.Vector3().crossVectors(axis, u).normalize();
      u.crossVectors(v, axis).normalize();
      return (_dt, t) => {
        const angle = TAU * speed * 0.15 * t + phase;
        object.position.copy(u).multiplyScalar(Math.cos(angle) * radius).addScaledVector(v, Math.sin(angle) * radius);
      };
    }
    case 'pulse':
      return (_dt, t) => object.scale.copy(baseScale).multiplyScalar(1 + (0.06 + 0.1 * Math.min(amount, 1))
        * Math.sin(TAU * speed * 0.6 * t + phase));
    case 'flow': {
      if (spec.shape !== 'tube' || !spec.points || spec.points.length < 2) {
        return (_dt, t) => object.scale.copy(baseScale).multiplyScalar(1 + 0.05 * Math.sin(TAU * speed * t));
      }
      const curve = curveThrough(spec.points);
      // Glowing beads along a wire; on a thicker pipe or vessel, thin glowing bands around it (beads as fat as the
      // tube would hide it). Spaced by length, so a short tube isn't crowded.
      const thickness = spec.size?.[0] ?? 0.1;
      const banded = thickness > 0.08;
      const count = Math.min(12, Math.max(3, Math.round(curve.getLength() / 0.8)));
      const geometry = new THREE.SphereGeometry(banded ? thickness * 1.18 : Math.max(thickness * 1.4, 0.05), 16, 10);
      if (banded) geometry.scale(1, 0.18, 1);
      const dots: THREE.Mesh[] = [];
      for (let i = 0; i < count; i += 1) {
        const dot = new THREE.Mesh(geometry, material(spec.material === 'glow-orange' ? 'glow-orange' : 'glow-blue',
          { opacity: 0.9 }));
        dot.userData.kitDecor = true;
        object.parent?.add(dot);
        dots.push(dot);
      }
      const tangent = new THREE.Vector3();
      const turn = new THREE.Quaternion();
      return (_dt, t) => {
        dots.forEach((dot, i) => {
          const u = (((t * speed * 0.25 + i / dots.length + (motion.phase ?? 0)) % 1) + 1) % 1;   // reversed too
          dot.position.copy(curve.getPointAt(u)).applyMatrix4(object.matrix);
          if (banded) {
            turn.setFromUnitVectors(AXES.y, curve.getTangentAt(u, tangent).normalize());
            dot.quaternion.copy(object.quaternion).multiply(turn);
          }
        });
      };
    }
    default:
      return () => undefined;
  }
}

/** A model the codegen model describes one part at a time. */
export class BuildAssembly {
  private readonly builder = new ModelBuilder();
  private readonly objects = new Map<string, THREE.Object3D>();
  private readonly motions: ((dt: number, t: number) => void)[] = [];
  readonly model: KitModel;
  readonly names: string[] = [];
  /** Part name -> its label, for the parts the codegen model labelled. */
  readonly labels = new Map<string, string>();

  constructor() {
    const motions = this.motions;
    this.builder.every((dt, t) => {
      for (const move of motions) move(dt, t);
    });
    this.model = this.builder.done();
  }

  /** Adds a part (ignoring a bad shape, a duplicate name, or one past the limit); true if it was added. */
  add(spec: PartSpec): boolean {
    if (!isShapeName(spec.shape) || this.objects.has(spec.name) || this.names.length >= MAX_BUILD_PARTS) return false;
    // Flat shapes and lathes (often an open dish or bowl) are seen from both sides.
    const flat = spec.shape === 'ring' || spec.shape === 'disc' || spec.shape === 'lathe';
    const look = material(spec.material ?? 'steel', flat ? { side: THREE.DoubleSide } : {});
    const parent = (spec.parent && this.objects.get(spec.parent)) || this.builder.root;
    const mesh = place(new THREE.Mesh(shapeGeometry(spec), look), {
      at: spec.at ?? [0, 0, 0], rotate: spec.rotate ?? [0, 0, 0],
    });
    // The label points at the part itself: the middle of a tube's path (the center of an arc is empty space), else
    // the center of its own shape, not of the parts hung on it.
    const marker = new THREE.Object3D();
    if (spec.shape === 'tube' && spec.points && spec.points.length >= 2) {
      marker.position.copy(curveThrough(spec.points).getPointAt(0.5));
    } else {
      mesh.geometry.computeBoundingBox();
      mesh.geometry.boundingBox!.getCenter(marker.position);
    }
    mesh.add(marker);
    this.builder.anchorAt(spec.name, marker);
    // Glass and water shells draw after other see-through parts, so a glow inside them (a filament, a flame)
    // still shows: see-through parts are otherwise sorted by distance, and a shell's center sits on what it holds.
    if (spec.material === 'glass' || spec.material === 'water') mesh.renderOrder = 1;
    parent.add(mesh);
    this.builder.tag(spec.name, mesh);
    this.objects.set(spec.name, mesh);
    this.names.push(spec.name);
    if (spec.label) this.labels.set(spec.name, spec.label);
    if (spec.motion) this.motions.push(motionUpdater(mesh, spec.motion, spec));
    return true;
  }
}

// ------------------------------------------------------------------------------------------------- spotlight

// A saturated blue at a moderate intensity: a brighter, paler glow washes small parts out to white on light pages.
const GLOW = new THREE.Color(0x1e7bff);
const DIM = 0.35;
const FOCUS_HOLD_S = 5;

interface MeshState {
  mesh: THREE.Mesh;
  materials: THREE.MeshStandardMaterial[];
  level: number;            // current opacity factor
  glow: number;             // current highlight 0..1
}

export interface SpotLabel {
  name: string;
  n: number;
  text: string;
}

/**
 * Lights up the part being talked about: its meshes glow, the others fade to a ghost, and its label is numbered.
 * After a few seconds without a new part everything comes back; labels stay.
 */
export class Spotlight {
  private readonly meshes: MeshState[] = [];
  private readonly members = new Map<string, Set<THREE.Mesh>>();
  private focused: string | null = null;
  private focusedAt = 0;
  readonly labels: SpotLabel[] = [];

  constructor(private readonly model: KitModel) {
    this.refresh();
  }

  /** Re-reads the model's meshes (builds grow). */
  refresh(): void {
    const known = new Set(this.meshes.map((s) => s.mesh));
    this.model.root.traverse((object) => {
      const mesh = object as THREE.Mesh;
      if (!mesh.isMesh || known.has(mesh) || mesh.userData.kitDecor) return;
      const list = (Array.isArray(mesh.material) ? mesh.material : [mesh.material])
        .filter((m): m is THREE.MeshStandardMaterial => (m as THREE.MeshStandardMaterial).isMeshStandardMaterial);
      for (const m of list) {
        m.userData.baseOpacity ??= m.opacity;
        m.userData.baseEmissive ??= m.emissive.getHex();
        m.userData.baseEmissiveIntensity ??= m.emissiveIntensity;
        m.userData.baseTransparent ??= m.transparent;
        m.userData.baseDepthWrite ??= m.depthWrite;
      }
      this.meshes.push({ mesh, materials: list, level: 1, glow: 0 });
    });
    this.members.clear();
    for (const [name, objects] of this.model.parts) {
      const set = new Set<THREE.Mesh>();
      for (const object of objects) object.traverse((o) => ((o as THREE.Mesh).isMesh ? set.add(o as THREE.Mesh) : undefined));
      this.members.set(name, set);
    }
  }

  focus(name: string, label: string, t: number): boolean {
    if (!this.members.has(name)) return false;
    this.focused = name;
    this.focusedAt = t;
    if (!this.labels.some((l) => l.name === name)) this.labels.push({ name, n: this.labels.length + 1, text: label });
    return true;
  }

  /** A numbered label without lighting the part up (a finished build labels all its parts). */
  label(name: string, text: string): boolean {
    if (!this.members.has(name) || this.labels.some((l) => l.name === name)) return false;
    this.labels.push({ name, n: this.labels.length + 1, text });
    return true;
  }

  get focusedPart(): string | null {
    return this.focused;
  }

  update(dt: number, t: number): void {
    if (this.focused && t - this.focusedAt > FOCUS_HOLD_S) this.focused = null;
    const lit = this.focused ? this.members.get(this.focused) : undefined;
    const ease = 1 - Math.exp(-dt * 7);
    const pulse = 0.32 + 0.14 * Math.sin(t * 4);
    for (const state of this.meshes) {
      const inFocus = lit?.has(state.mesh) ?? false;
      const targetLevel = lit && !inFocus ? DIM : 1;
      const targetGlow = inFocus ? 1 : 0;
      if (Math.abs(state.level - targetLevel) < 0.002 && Math.abs(state.glow - targetGlow) < 0.002 && !inFocus) continue;
      state.level += (targetLevel - state.level) * ease;
      state.glow += (targetGlow - state.glow) * ease;
      for (const m of state.materials) {
        const base = m.userData.baseOpacity as number;
        const faded = state.level < 0.995;
        const transparent = faded || (m.userData.baseTransparent as boolean);
        if (m.transparent !== transparent) {
          m.transparent = transparent;
          m.needsUpdate = true;
        }
        m.opacity = base * state.level;
        m.depthWrite = faded ? false : (m.userData.baseDepthWrite as boolean);
        // A part with no glow of its own gets a modest blue one; a part that glows already (the Sun, a flame) glows
        // brighter in its own color. Adding more light than that washes small parts out to white.
        const baseEmissive = m.userData.baseEmissive as number;
        const baseIntensity = m.userData.baseEmissiveIntensity as number;
        if (baseEmissive === 0) {
          m.emissive.copy(GLOW);
          m.emissiveIntensity = state.glow * pulse;
        } else {
          m.emissive.setHex(baseEmissive);
          m.emissiveIntensity = baseIntensity * (1 + 0.6 * state.glow);
        }
      }
    }
  }
}

/** A fallback model for an id the extension doesn't know (a newer backend): a labelled placeholder cube. */
export function placeholderModel(): KitModel {
  const builder = new ModelBuilder();
  builder.mesh('model', new THREE.BoxGeometry(2, 2, 2), surface(0x8fa4c8, { roughness: 0.4 }));
  return builder.done();
}
