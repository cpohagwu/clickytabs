/**
 * A cutaway turbofan lying along x, intake on the left: the big fan, an eight-stage compressor, the glowing annular
 * combustor, four turbine stages and the exhaust nozzle, all on one central shaft. A quarter of the nacelle and core
 * casing is cut away; air (blue) streams in, part of it through the core where it leaves as hot gas (orange).
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

import { material, surface } from '../materials';
import { ModelBuilder, smooth } from '../model';
import type { PrefabDef } from './index';

const PARTS = ['fan', 'compressor', 'combustor', 'turbine', 'nozzle', 'shaft'] as const;

const TAU = Math.PI * 2;
const FACE = 0.8;                 // radians about y: a three-quarter view of the intake and the cut
const KEEP = 1.5 * Math.PI;       // casings keep three quarters; the quarter facing the viewer is cut away
const SPIN = 2.2;                 // shaft speed, rad/s

type Profile = [number, number][];  // (radius, x) pairs

/**
 * Yaw over time. The camera is fitted to the model's axis-aligned box when it appears, so the model starts square
 * (a tight fit) and swings into its three-quarter view while it pops in; then it sways gently.
 */
function yaw(time: number): number {
  return FACE * smooth(time / 1.1) + 0.26 * Math.sin(time * 0.25);
}

/** A surface of revolution around the x axis (sweeping `keep` radians; phi 0 faces +z, the cut is +y/+z). */
function latheX(points: Profile, keep = TAU, segments = 72): THREE.BufferGeometry {
  const geometry = new THREE.LatheGeometry(points.map(([r, x]) => new THREE.Vector2(r, x)), segments, 0, keep);
  geometry.rotateZ(-Math.PI / 2);
  return geometry;
}

/** A thin ring around the x axis, over the same angles as `latheX`. */
function ringX(radius: number, tube: number, keep = TAU): THREE.BufferGeometry {
  const geometry = new THREE.TorusGeometry(radius, tube, 8, 72, keep);
  // Torus (cos u, sin u, 0) -> lathe angle u: z = cos u, y = -sin u, and the torus axis becomes x.
  geometry.applyMatrix4(new THREE.Matrix4().makeBasis(new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, -1, 0),
    new THREE.Vector3(1, 0, 0)));
  return geometry;
}

/** Linear interpolation through (x, value) knots. */
function knots(points: [number, number][]): (x: number) => number {
  return (x) => {
    if (x <= points[0]![0]) return points[0]![1];
    for (let i = 1; i < points.length; i += 1) {
      const [x1, v1] = points[i]!;
      const [x0, v0] = points[i - 1]!;
      if (x <= x1) return v0 + ((v1 - v0) * (x - x0)) / (x1 - x0);
    }
    return points[points.length - 1]![1];
  };
}

/**
 * A bladed disc around the x axis. Each blade is a thin plate from `hub` to `tip`, its chord turned from axial
 * (pitch 0) toward the plane of rotation as it goes out, like a real fan or compressor blade.
 */
function rotorGeometry(o: { hub: number; tip: number; count: number; chord: number; chordTip?: number; thickness: number;
  pitchHub: number; pitchTip: number; disc?: number }): THREE.BufferGeometry {
  const pieces: THREE.BufferGeometry[] = [];
  const chordTip = o.chordTip ?? o.chord;
  for (let i = 0; i < o.count; i += 1) {
    const blade = new THREE.BoxGeometry(o.chord, o.tip - o.hub, o.thickness, 2, 8, 1);
    blade.translate(0, (o.hub + o.tip) / 2, 0);
    const position = blade.attributes.position as THREE.BufferAttribute;
    for (let v = 0; v < position.count; v += 1) {
      const y = position.getY(v);
      const s = (y - o.hub) / (o.tip - o.hub);
      const pitch = o.pitchHub + (o.pitchTip - o.pitchHub) * s;
      const x = position.getX(v) * ((o.chord + (chordTip - o.chord) * s) / o.chord);
      const z = position.getZ(v) + Math.abs(x) * 0.12;          // a little camber
      position.setXYZ(v, x * Math.cos(pitch) - z * Math.sin(pitch), y, x * Math.sin(pitch) + z * Math.cos(pitch));
    }
    blade.rotateX((i / o.count) * TAU);
    pieces.push(blade);
  }
  const disc = new THREE.CylinderGeometry(o.hub + 0.01, o.hub + 0.01, o.disc ?? o.chord * 0.9, 40);
  disc.rotateZ(Math.PI / 2);
  pieces.push(disc);
  const merged = mergeGeometries(pieces);
  merged.computeVertexNormals();
  return merged;
}

// The core gas path: outer and inner radius along the engine.
const coreOuter = knots([[-2.3, 0.98], [-0.42, 0.7], [-0.3, 0.86], [0.92, 0.86], [1.02, 0.76], [2.25, 0.98], [3.75, 0.66]]);
const coreInner = knots([[-2.3, 0.4], [-0.42, 0.52], [0.92, 0.52], [1.02, 0.52], [2.25, 0.46], [3.5, 0.06]]);
const cowlOuter = knots([[-2.3, 1.0], [-1.6, 1.1], [0.2, 1.16], [1.6, 1.1], [2.3, 1.04], [3.75, 0.7]]);

function build() {
  const b = new ModelBuilder();
  const turn = b.group(null);
  const rotor = b.group(null, { parent: turn });          // everything on the shaft turns together

  // --- Casings (structure, not named parts): a see-through nacelle and core cowl, a quarter cut away.
  const nacelleProfile: Profile = [
    [1.74, -3.36], [1.69, -3.25], [1.67, -2.9], [1.66, -2.0], [1.6, -0.6], [1.5, 0.42],
    [1.56, 0.42], [1.78, -0.6], [1.93, -2.0], [1.95, -2.8], [1.88, -3.24], [1.8, -3.37], [1.74, -3.36],
  ];
  b.mesh(null, latheX(nacelleProfile, KEEP), surface(0xbcd3ee, { opacity: 0.26, roughness: 0.25, metalness: 0.2 }), { parent: turn });
  const rim = (r: number, x: number, color: number): void => {
    b.mesh(null, ringX(r, 0.025, KEEP), surface(color, { metalness: 0.5, roughness: 0.35 }), { parent: turn, at: [x, 0, 0] });
  };
  rim(1.8, -3.34, 0x8796ad);
  rim(1.53, 0.42, 0x8796ad);
  const cowlProfile: Profile = [];
  for (let x = -2.3; x <= 2.3001; x += 0.1) cowlProfile.push([coreOuter(x) + 0.015, x]);
  for (let x = 2.3; x >= -2.3001; x -= 0.1) cowlProfile.push([cowlOuter(x), x]);
  cowlProfile.push([coreOuter(-2.3) + 0.015, -2.3]);
  b.mesh(null, latheX(cowlProfile, KEEP), surface(0xa9b8cc, { opacity: 0.3, roughness: 0.3, metalness: 0.3 }), { parent: turn });
  rim(1.0, -2.3, 0x7d8aa0);

  // Fan exit guide vanes: static struts across the bypass duct.
  const vanes: THREE.BufferGeometry[] = [];
  for (let i = 0; i < 14; i += 1) {
    const vane = new THREE.BoxGeometry(0.16, 0.55, 0.018);
    vane.translate(0, 1.38, 0);
    vane.rotateX((i / 14) * TAU + 0.1);
    vanes.push(vane);
  }
  b.mesh(null, mergeGeometries(vanes), surface(0xa7b6cb, { metalness: 0.4, roughness: 0.4, opacity: 0.4 }),
    { parent: turn, at: [-1.95, 0, 0] });

  // --- Fan: spinner and wide-chord blades.
  const spinner = latheX([[0, -3.5], [0.16, -3.42], [0.3, -3.22], [0.41, -3.0], [0.47, -2.8], [0.47, -2.62], [0, -2.62]]);
  b.mesh('fan', spinner, surface(0xe9edf3, { metalness: 0.4, roughness: 0.25 }), { parent: rotor });
  b.mesh('fan', rotorGeometry({ hub: 0.46, tip: 1.63, count: 18, chord: 0.42, chordTip: 0.66, thickness: 0.035,
    pitchHub: 0.35, pitchTip: 1.05, disc: 0.3 }), surface(0x4f6488, { metalness: 0.65, roughness: 0.3 }),
  { parent: rotor, at: [-2.72, 0, 0] });

  // --- Compressor: eight stages, blades getting shorter as the air is squeezed.
  const compressorLook = (): THREE.MeshStandardMaterial => surface(0x7fb0e8, { metalness: 0.45, roughness: 0.3 });
  for (let i = 0; i < 8; i += 1) {
    const x = -2.12 + i * 0.235;
    const hub = coreInner(x);
    b.mesh('compressor', rotorGeometry({ hub, tip: coreOuter(x) - 0.03, count: 32, chord: 0.15, thickness: 0.02,
      pitchHub: 0.55, pitchTip: 0.8, disc: 0.1 }), compressorLook(), { parent: rotor, at: [x, 0, 0] });
  }
  // The compressor drum under the blades.
  b.mesh('compressor', latheX([[0.34, -2.32], [0.4, -2.25], [0.5, -0.5], [0.4, -0.4], [0.34, -0.4]]),
    surface(0x6f8fb8, { metalness: 0.5, roughness: 0.35 }), { parent: rotor });

  // --- Combustor: the annular flame tube with its fuel nozzles; the flame inside is decor.
  const linerProfile: Profile = [];
  for (let i = 0; i <= 28; i += 1) {
    const a = (i / 28) * TAU;
    linerProfile.push([0.69 + Math.sin(a) * 0.14, 0.32 + Math.cos(a) * 0.55]);
  }
  b.mesh('combustor', latheX(linerProfile, KEEP), surface(0xf26a1b, { emissive: 0xd93a00, emissiveIntensity: 0.55,
    roughness: 0.5, opacity: 0.88 }), { parent: turn });
  const nozzles: THREE.BufferGeometry[] = [];
  for (let i = 0; i < 14; i += 1) {
    const a = (i / 14) * TAU;
    if (a > 1.5 * Math.PI) continue;
    const n = new THREE.CylinderGeometry(0.035, 0.05, 0.22, 10);
    n.rotateZ(Math.PI / 2);
    n.translate(-0.3, -0.69 * Math.sin(a), 0.69 * Math.cos(a));
    nozzles.push(n);
  }
  b.mesh('combustor', mergeGeometries(nozzles), material('brass'), { parent: turn });
  const flameLook = new THREE.MeshBasicMaterial({ color: 0xffc040, transparent: true, opacity: 0.9 });
  const flame = b.mesh(null, latheX([[0.69, -0.12], [0.77, 0.15], [0.74, 0.55], [0.69, 0.8], [0.64, 0.55], [0.61, 0.15],
    [0.69, -0.12]], KEEP), flameLook, { parent: turn });
  flame.userData.kitDecor = true;

  // --- Turbine: four stages, blades growing as the gas expands.
  const turbineLook = (): THREE.MeshStandardMaterial => surface(0xd4844a, { metalness: 0.55, roughness: 0.3 });
  for (let i = 0; i < 4; i += 1) {
    const x = 1.15 + i * 0.32;
    b.mesh('turbine', rotorGeometry({ hub: coreInner(x), tip: coreOuter(x) - 0.03, count: 30, chord: 0.17, thickness: 0.022,
      pitchHub: -0.75, pitchTip: -0.55, disc: 0.12 }), turbineLook(), { parent: rotor, at: [x, 0, 0] });
  }

  // --- Nozzle: the tapering exhaust duct and the exhaust cone (plug) inside it.
  const nozzleProfile: Profile = [[0.99, 2.25], [0.93, 2.8], [0.8, 3.4], [0.67, 3.78], [0.71, 3.8], [0.86, 3.4], [1.0, 2.8],
    [1.05, 2.25], [0.99, 2.25]];
  b.mesh('nozzle', latheX(nozzleProfile, KEEP), surface(0x6e7c93, { metalness: 0.6, roughness: 0.35 }), { parent: turn });
  b.mesh('nozzle', latheX([[0.47, 2.22], [0.44, 2.6], [0.33, 3.05], [0.16, 3.42], [0, 3.58]]),
    surface(0x7d8698, { metalness: 0.6, roughness: 0.3 }), { parent: turn });
  b.anchorAt('nozzle', b.group(null, { parent: turn, at: [3.55, -0.78, 0.15] }));

  // --- Shaft: one spool from the fan to the turbine.
  b.mesh('shaft', new THREE.CylinderGeometry(0.11, 0.11, 5.1, 20), material('brass'),
    { parent: rotor, at: [-0.2, 0, 0], rotate: [0, 0, 90] });
  for (const x of [-0.95, 0.35, 0.95]) {                  // bearing collars, visible between the discs
    b.mesh('shaft', new THREE.CylinderGeometry(0.17, 0.17, 0.08, 20), material('brass'), { parent: rotor, at: [x, 0, 0],
      rotate: [0, 0, 90] });
  }
  b.anchorAt('shaft', b.group(null, { parent: turn, at: [0.35, 0.11, 0.05] }));
  b.anchorAt('combustor', b.group(null, { parent: turn, at: [0.32, 0.7, -0.15] }));

  // --- Air: blue in through the fan; the core stream turns orange after the combustor and leaves fast.
  const FLOW = 120;
  const dots = new THREE.InstancedMesh(new THREE.SphereGeometry(0.045, 8, 6), new THREE.MeshBasicMaterial({ color: 0xffffff }), FLOW);
  dots.userData.kitDecor = true;
  dots.frustumCulled = false;
  turn.add(dots);
  let seed = 11;
  const random = (): number => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  const flows = Array.from({ length: FLOW }, (_, i) => ({
    core: i % 5 < 2,
    angle: random() * TAU,
    lane: random(),
    phase: random(),
    speed: 0.16 + random() * 0.05,
  }));
  const cold = new THREE.Color(0x56c2ff);
  const hot = new THREE.Color(0xff7a2a);
  const tint = new THREE.Color();
  const matrix = new THREE.Matrix4();
  const at = new THREE.Vector3();
  const quaternion = new THREE.Quaternion();
  const size = new THREE.Vector3();
  const placeFlow = (dt: number): void => {
    flows.forEach((f, i) => {
      f.phase = (f.phase + f.speed * dt) % 1;
      let x: number;
      let r: number;
      if (f.core) {
        x = -3.9 + f.phase * 8.2;
        const inside = Math.min(Math.max(x, -2.3), 3.75);
        const mid = coreInner(inside) + (coreOuter(inside) - coreInner(inside)) * (0.25 + f.lane * 0.5);
        r = x < -2.3 ? mid + (x + 2.3) * -0.05 : x > 3.75 ? mid + (x - 3.75) * 0.12 : mid;
        if (x > -0.3 && x < 0.95) r = 0.69 + (f.lane - 0.5) * 0.18;
        const heat = Math.min(Math.max((x + 0.3) / 0.8, 0), 1);
        tint.copy(cold).lerp(hot, heat);
      } else {
        x = -3.9 + f.phase * 6.4;
        const duct = x < 0.42 ? cowlOuter(Math.max(x, -2.3)) + 0.08 + (1.6 - cowlOuter(Math.max(x, -2.3)) - 0.14) * f.lane
          : cowlOuter(x) + 0.08 + f.lane * 0.3;
        r = x < -2.9 ? 1.05 + f.lane * 0.55 : duct;
        tint.copy(cold);
      }
      const fade = Math.min(1, f.phase * 8, (1 - f.phase) * 6);
      at.set(x, -Math.sin(f.angle) * r, Math.cos(f.angle) * r);
      size.set(1 + (f.core && x > 0.9 ? 1.4 : 0.6), 1, 1).multiplyScalar(Math.max(fade, 0.001));
      matrix.compose(at, quaternion, size);
      dots.setMatrixAt(i, matrix);
      dots.setColorAt(i, tint);
    });
    dots.instanceMatrix.needsUpdate = true;
    if (dots.instanceColor) dots.instanceColor.needsUpdate = true;
  };
  placeFlow(0);

  let time = 0;
  b.every((dt) => {
    time += dt;
    rotor.rotation.x += SPIN * dt;
    turn.rotation.y = yaw(time);
    flame.scale.set(1, 0.97 + Math.random() * 0.06, 0.97 + Math.random() * 0.06);
    flameLook.opacity = 0.7 + Math.random() * 0.25;
    placeFlow(dt);
  });
  return b.done();
}

export const jetEngine: PrefabDef = { id: 'jet-engine', parts: PARTS, steps: [], build };
