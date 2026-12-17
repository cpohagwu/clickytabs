/**
 * The Earth with one octant cut out, showing its layers on the cut faces: a thin crust under oceans and continents,
 * the orange-red mantle, the yellow-orange liquid outer core and the bright, glowing inner core (a whole ball sitting in
 * the corner of the cut). The crust is drawn thicker than it really is so it can be seen. Tilted on its axis.
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

import { surface } from '../materials';
import { ModelBuilder, smooth } from '../model';
import type { PrefabDef } from './index';

const PARTS = ['crust', 'mantle', 'outer-core', 'inner-core'] as const;

const TAU = Math.PI * 2;
const FACE = -0.5;                         // yaw that turns the cut octant toward the default view
const R = 3;
const CRUST = 2.78;                        // inner radius of the crust (exaggerated: really ~0.5% of the radius)
const MANTLE = 1.66;                       // core-mantle boundary (0.55 R, true to scale)
const INNER = 0.82;                        // inner core (drawn a little larger than its 0.19 R)
const TILT = new THREE.Matrix4().makeRotationZ((-23.4 * Math.PI) / 180);   // axial tilt: the north pole leans right

// ------------------------------------------------------------------------------------------- deterministic noise

function hash(x: number, y: number, z: number): number {
  let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(z, 1440662683);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function valueNoise(x: number, y: number, z: number): number {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const zi = Math.floor(z);
  const fade = (t: number): number => t * t * (3 - 2 * t);
  const u = fade(x - xi);
  const v = fade(y - yi);
  const w = fade(z - zi);
  const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
  const corner = (dx: number, dy: number, dz: number): number => hash(xi + dx, yi + dy, zi + dz);
  return lerp(
    lerp(lerp(corner(0, 0, 0), corner(1, 0, 0), u), lerp(corner(0, 1, 0), corner(1, 1, 0), u), v),
    lerp(lerp(corner(0, 0, 1), corner(1, 0, 1), u), lerp(corner(0, 1, 1), corner(1, 1, 1), u), v), w);
}

function fbm(x: number, y: number, z: number, octaves = 5): number {
  let sum = 0;
  let amplitude = 0.5;
  let frequency = 1;
  for (let i = 0; i < octaves; i += 1) {
    sum += amplitude * valueNoise(x * frequency + 17.3 * i, y * frequency, z * frequency);
    amplitude *= 0.5;
    frequency *= 2.03;
  }
  return sum / (1 - 0.5 ** octaves);
}

// ------------------------------------------------------------------------------------------- geometry

/** A sphere without the +x/+y/+z octant: the upper half sweeps three quarters, the lower half is whole. */
function cutSphere(radius: number, widthSegments: number, heightSegments: number): THREE.BufferGeometry {
  const upper = new THREE.SphereGeometry(radius, (widthSegments * 3) / 4, heightSegments / 2, Math.PI, 1.5 * Math.PI, 0, Math.PI / 2);
  const lower = new THREE.SphereGeometry(radius, widthSegments, heightSegments / 2, 0, TAU, Math.PI / 2, Math.PI / 2);
  return mergeGeometries([upper, lower]);
}

const FACES = [
  new THREE.Matrix4(),                                                                                   // z = 0, x,y > 0
  new THREE.Matrix4().makeBasis(new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, 1, 0), new THREE.Vector3(-1, 0, 0)),  // x = 0
  new THREE.Matrix4().makeBasis(new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, -1, 0)),  // y = 0
];

/** The three flat quarter-annuli where the cut octant slices a layer, colored by radius. */
function cutFaces(inner: number, outer: number, colorAt: (r: number) => THREE.Color): THREE.BufferGeometry {
  const faces = FACES.map((m) => {
    const ring = inner > 0
      ? new THREE.RingGeometry(inner, outer, 40, Math.max(2, Math.round((outer - inner) * 6)), 0, Math.PI / 2)
      : new THREE.CircleGeometry(outer, 40, 0, Math.PI / 2);
    ring.applyMatrix4(m);
    return ring;
  });
  const merged = mergeGeometries(faces);
  const position = merged.attributes.position as THREE.BufferAttribute;
  const colors = new Float32Array(position.count * 3);
  const p = new THREE.Vector3();
  for (let i = 0; i < position.count; i += 1) colorAt(p.fromBufferAttribute(position, i).length()).toArray(colors, i * 3);
  merged.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return merged;
}

/** A color ramp from `a` at radius r0 to `b` at r1. */
function ramp(r0: number, r1: number, a: number, b: number): (r: number) => THREE.Color {
  const ca = new THREE.Color(a);
  const cb = new THREE.Color(b);
  return (r) => ca.clone().lerp(cb, Math.min(Math.max((r - r0) / (r1 - r0), 0), 1));
}

/** Oceans, continents, deserts and ice caps as vertex colors on the crust's outer surface. */
function paintContinents(geometry: THREE.BufferGeometry): void {
  const position = geometry.attributes.position as THREE.BufferAttribute;
  const colors = new Float32Array(position.count * 3);
  const p = new THREE.Vector3();
  const color = new THREE.Color();
  const deep = new THREE.Color(0x1f5fbf);
  const shallow = new THREE.Color(0x3f93e0);
  const green = new THREE.Color(0x3f9a46);
  const forest = new THREE.Color(0x2f7d3c);
  const desert = new THREE.Color(0xcfae6a);
  const rock = new THREE.Color(0x8f7050);
  const ice = new THREE.Color(0xf1f6fb);
  for (let i = 0; i < position.count; i += 1) {
    p.fromBufferAttribute(position, i).normalize();
    const land = fbm(p.x * 1.35 + 3.1, p.y * 1.35, p.z * 1.35 - 1.3, 4) + (fbm(p.x * 5 + 2, p.y * 5, p.z * 5, 2) - 0.5) * 0.08;
    const detail = fbm(p.x * 6 + 9, p.y * 6, p.z * 6, 3);
    const lat = Math.abs(p.y);
    const sea = 0.515;
    if (lat > 0.91 || (lat > 0.84 && land + detail * 0.2 > 0.6)) color.copy(ice);
    else if (land < sea) color.copy(deep).lerp(shallow, Math.min(Math.max((land - sea + 0.035) / 0.035, 0), 1));
    else {
      const dry = lat > 0.18 && lat < 0.5 && detail > 0.5;
      color.copy(forest).lerp(green, detail);
      if (dry) color.lerp(desert, Math.min((detail - 0.5) * 4, 1));
      if (land > 0.66) color.lerp(rock, Math.min((land - 0.66) * 6, 0.8));
    }
    color.toArray(colors, i * 3);
  }
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
}

/**
 * Framing. The runtime fits the camera to the bounding sphere of the model's axis-aligned box; a ball's box is a cube
 * whose corners lie 1.73 radii out, so the globe would sit small in the frame. Each mesh's box is clipped to a smaller
 * cube instead (here boxes only serve framing and label anchors; frustum culling uses bounding spheres). The meshes
 * have no rotation of their own when the model appears, so the clipped cube is the model's box.
 */
function frameAsBall(root: THREE.Object3D, half: number): void {
  const cube = new THREE.Box3(new THREE.Vector3(-half, -half, -half), new THREE.Vector3(half, half, half));
  root.traverse((object) => {
    const mesh = object as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.geometry.computeBoundingBox();
    mesh.geometry.boundingBox!.intersect(cube);
  });
}

function build() {
  const b = new ModelBuilder();
  const turn = b.group(null);
  const earth = b.group(null, { parent: turn });
  const tilted = <T extends THREE.BufferGeometry>(geometry: T): T => geometry.applyMatrix4(TILT);

  // Crust: the outer surface (oceans and continents) and the thin brown band on the cut faces.
  const outer = cutSphere(R, 160, 96);
  paintContinents(outer);
  b.mesh('crust', tilted(outer), surface(0xffffff, { vertexColors: true, roughness: 0.65 }), { parent: earth });
  b.mesh('crust', tilted(cutFaces(CRUST, R, ramp(CRUST, R, 0x6e4128, 0x9c6a40))),
    surface(0xffffff, { vertexColors: true, roughness: 0.8, side: THREE.DoubleSide }), { parent: earth });

  // Mantle and outer core: their cut faces, plus their own (normally hidden) spheres so they stay solid when the
  // spotlight fades the layers around them.
  b.mesh('mantle', tilted(cutFaces(MANTLE, CRUST, ramp(MANTLE, CRUST, 0xb3221a, 0xe9602a))),
    surface(0xffffff, { vertexColors: true, roughness: 0.7, side: THREE.DoubleSide }), { parent: earth });
  b.mesh('mantle', tilted(cutSphere(CRUST - 0.005, 96, 64)), surface(0xd84a24, { roughness: 0.7 }), { parent: earth });
  b.mesh('outer-core', tilted(cutFaces(INNER, MANTLE, ramp(INNER, MANTLE, 0xf4a815, 0xe5800e))),
    surface(0xffffff, { vertexColors: true, roughness: 0.55, side: THREE.DoubleSide }),
    { parent: earth });
  b.mesh('outer-core', tilted(cutSphere(MANTLE - 0.005, 80, 48)), surface(0xf39a1c, { roughness: 0.55 }), { parent: earth });

  // Inner core: a whole, glowing ball in the corner of the cut.
  b.mesh('inner-core', new THREE.SphereGeometry(INNER, 48, 32),
    surface(0xffdc4a, { emissive: 0xff9c00, emissiveIntensity: 0.42, roughness: 0.35, metalness: 0.1 }), { parent: earth });

  // The spin axis through the poles (decor).
  const axis = b.mesh(null, tilted(new THREE.CylinderGeometry(0.035, 0.035, 2 * R + 1.3, 12)), surface(0xb8c2d2, { metalness: 0.6, roughness: 0.3 }),
    { parent: earth });
  axis.userData.kitDecor = true;

  // Labels on the faces of the cut, one layer per face so they spread out.
  const onFace = (face: number, r: number, angle: number): THREE.Group => {
    const p = new THREE.Vector3(Math.cos(angle) * r, Math.sin(angle) * r, 0.02).applyMatrix4(FACES[face]!).applyMatrix4(TILT);
    return b.group(null, { parent: earth, at: [p.x, p.y, p.z] });
  };
  b.anchorAt('crust', onFace(0, R - 0.02, 1.35));
  b.anchorAt('mantle', onFace(0, (CRUST + MANTLE) / 2, 0.55));
  b.anchorAt('outer-core', onFace(1, (MANTLE + INNER) / 2, 0.9));
  const core = new THREE.Vector3(0.45, 0.45, 0.45).applyMatrix4(TILT);
  b.anchorAt('inner-core', b.group(null, { parent: earth, at: [core.x, core.y, core.z] }));
  frameAsBall(b.root, R * 0.8);

  // It swings the cut toward the viewer as it appears, then rocks gently while turning with the camera.
  let time = 0;
  b.every((dt) => {
    time += dt;
    turn.rotation.y = FACE * smooth(time / 1.1) + 0.3 * Math.sin(time * 0.22);
  });
  return b.done();
}

export const earthLayers: PrefabDef = { id: 'earth-layers', parts: PARTS, steps: [], build };
