/**
 * A Bohr-style carbon-12 atom: a nucleus of six red protons and six blue-gray neutrons, and six glowing electrons, two on
 * each of three orbits. The orbits are circles in tilted planes, so from the front they read as the classic three
 * crossed ellipses; electrons pass in front of and behind the nucleus.
 */
import * as THREE from 'three';

import { surface } from '../materials';
import { ModelBuilder } from '../model';
import type { PrefabDef } from './index';

const PARTS = ['nucleus', 'protons', 'neutrons', 'electrons', 'shells'] as const;

const ORBIT_R = 3;
const ORBIT_TILT = (68 * Math.PI) / 180;  // each orbit's plane leans this far from the screen
const NUCLEON_R = 0.42;
const ELECTRON_SPEED = 0.7;               // rad/s
const TRAIL = 6;

// Face the default camera (it looks from azimuth ~23 degrees, ~12 degrees up), so the symbol is seen head on.
const FRONT = new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler((-12.5 * Math.PI) / 180, (22.8 * Math.PI) / 180, 0, 'YXZ'));

/** Orbit k's plane: a circle in the screen plane, leaned back about its long axis, then turned by k * 60 degrees. */
function orbitFrame(k: number): THREE.Matrix4 {
  return new THREE.Matrix4().multiplyMatrices(FRONT,
    new THREE.Matrix4().makeRotationZ((k * Math.PI) / 3 + 0.2).multiply(new THREE.Matrix4().makeRotationX(ORBIT_TILT)));
}

/**
 * Framing. The runtime fits the camera to the bounding sphere of the model's axis-aligned box; the box of a round model
 * is a cube whose corners lie 1.73 radii out, so the atom would sit small in the frame. Each mesh's box (an instanced
 * mesh has its own) is clipped to a smaller cube around the model's center instead. Boxes only serve framing and label
 * anchors here; frustum culling uses bounding spheres.
 */
function frameAsBall(root: THREE.Object3D, half: number): void {
  const cube = new THREE.Box3(new THREE.Vector3(-half, -half, -half), new THREE.Vector3(half, half, half));
  const inverse = new THREE.Matrix4();
  root.updateMatrixWorld(true);
  root.traverse((object) => {
    const mesh = object as THREE.Mesh;
    if (!mesh.isMesh) return;
    const local = cube.clone().applyMatrix4(inverse.copy(mesh.matrixWorld).invert());
    const instanced = mesh as unknown as THREE.InstancedMesh;
    if (instanced.isInstancedMesh) {
      instanced.computeBoundingBox();
      instanced.boundingBox!.intersect(local);
    } else {
      mesh.geometry.computeBoundingBox();
      mesh.geometry.boundingBox!.intersect(local);
    }
  });
}

function build() {
  const b = new ModelBuilder();
  const turn = b.group(null);

  // --- Nucleus: twelve nucleons packed on an icosahedron, protons and neutrons mixed.
  const nucleus = b.group('nucleus', { parent: turn });
  const phi = (1 + Math.sqrt(5)) / 2;
  const scale = (2 * NUCLEON_R * 0.97) / 2;            // neighbours (edge 2 units) just touch
  const sites: [number, number, number, boolean][] = [   // x, y, z, proton?
    [0, 1, phi, true], [0, -1, phi, false], [phi, 0, 1, false], [-phi, 0, 1, true],
    [1, phi, 0, true], [-1, phi, 0, false], [1, -phi, 0, false], [-1, -phi, 0, true],
    [0, 1, -phi, false], [0, -1, -phi, true], [phi, 0, -1, true], [-phi, 0, -1, false],
  ];
  const tumble = new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(0.35, 0.5, 0.15)).premultiply(FRONT);
  const nucleons: { mesh: THREE.Mesh; home: THREE.Vector3; phase: number }[] = [];
  const protonAt: THREE.Mesh[] = [];
  const neutronAt: THREE.Mesh[] = [];
  sites.forEach(([x, y, z, proton], i) => {
    const home = new THREE.Vector3(x, y, z).multiplyScalar(scale).applyMatrix4(tumble);
    const look = proton ? surface(0xe2453a, { roughness: 0.32, metalness: 0.05 }) : surface(0x6c86b4, { roughness: 0.36, metalness: 0.1 });
    const mesh = b.mesh(proton ? 'protons' : 'neutrons', new THREE.SphereGeometry(NUCLEON_R, 32, 24), look,
      { parent: nucleus, at: [home.x, home.y, home.z] });
    nucleons.push({ mesh, home, phase: i * 1.7 });
    (proton ? protonAt : neutronAt).push(mesh);
  });
  // A filler in the middle so no gap shows between the nucleons.
  b.mesh('nucleus', new THREE.SphereGeometry(scale * 1.25, 24, 16), surface(0x9a5a6a, { roughness: 0.5 }), { parent: nucleus });
  const front = new THREE.Vector3(0, 0, 1).applyMatrix4(FRONT);
  const frontMost = (list: THREE.Mesh[], side: number): THREE.Mesh => list.reduce((best, m) =>
    m.position.dot(front) + side * m.position.x * 0.6 > best.position.dot(front) + side * best.position.x * 0.6 ? m : best);
  b.anchorAt('protons', frontMost(protonAt, -1));
  b.anchorAt('neutrons', frontMost(neutronAt, 1));
  const top = new THREE.Vector3(0, 0.62, 0).applyMatrix4(FRONT);
  b.anchorAt('nucleus', b.group(null, { parent: turn, at: [top.x, top.y, top.z] }));

  // --- Shells: three thin rings; electrons: two per ring, glowing, with a fading trail (decor).
  const electrons: { mesh: THREE.Mesh; halo: THREE.Mesh; frame: THREE.Matrix4; angle: number }[] = [];
  const trail = new THREE.InstancedMesh(new THREE.SphereGeometry(0.1, 10, 8),
    new THREE.MeshBasicMaterial({ color: 0x4aa8ff, transparent: true, opacity: 0.5, depthWrite: false }), 6 * TRAIL);
  trail.userData.kitDecor = true;
  trail.frustumCulled = false;
  turn.add(trail);
  for (let k = 0; k < 3; k += 1) {
    const frame = orbitFrame(k);
    const ring = new THREE.TorusGeometry(ORBIT_R, 0.036, 10, 160).applyMatrix4(frame);
    b.mesh('shells', ring, surface(0x4a7fd6, { roughness: 0.3, metalness: 0.2, emissive: 0x1d4fa8, emissiveIntensity: 0.35 }),
      { parent: turn });
    for (let j = 0; j < 2; j += 1) {
      const mesh = b.mesh('electrons', new THREE.SphereGeometry(0.2, 24, 16),
        surface(0x1a6cf0, { emissive: 0x1f6fff, emissiveIntensity: 0.55, roughness: 0.3 }), { parent: turn });
      const halo = b.mesh(null, new THREE.SphereGeometry(0.34, 20, 14),
        new THREE.MeshBasicMaterial({ color: 0x4aa8ff, transparent: true, opacity: 0.2, depthWrite: false }), { parent: turn });
      halo.userData.kitDecor = true;
      electrons.push({ mesh, halo, frame, angle: k * 2.1 + j * Math.PI + 0.4 });
    }
  }
  const shellLabel = new THREE.Vector3(-ORBIT_R, 0, 0).applyMatrix4(orbitFrame(0));
  b.anchorAt('shells', b.group(null, { parent: turn, at: [shellLabel.x, shellLabel.y, shellLabel.z] }));
  b.anchorAt('electrons', electrons[0]!.mesh);

  const at = new THREE.Vector3();
  const matrix = new THREE.Matrix4();
  const place = (dt: number, t: number): void => {
    electrons.forEach((e, i) => {
      e.angle += ELECTRON_SPEED * dt;
      at.set(Math.cos(e.angle) * ORBIT_R, Math.sin(e.angle) * ORBIT_R, 0).applyMatrix4(e.frame);
      e.mesh.position.copy(at);
      e.halo.position.copy(at);
      e.halo.scale.setScalar(1 + 0.12 * Math.sin(t * 5 + i));
      for (let s = 0; s < TRAIL; s += 1) {
        const back = e.angle - (s + 1) * 0.085;
        at.set(Math.cos(back) * ORBIT_R, Math.sin(back) * ORBIT_R, 0).applyMatrix4(e.frame);
        const size = 1.25 * (1 - (s + 1) / (TRAIL + 1));
        matrix.makeScale(size, size, size).setPosition(at);
        trail.setMatrixAt(i * TRAIL + s, matrix);
      }
    });
    trail.instanceMatrix.needsUpdate = true;
    // The nucleons jiggle a little around their sites.
    for (const n of nucleons) {
      n.mesh.position.set(n.home.x + 0.018 * Math.sin(t * 3.1 + n.phase), n.home.y + 0.018 * Math.sin(t * 2.7 + n.phase * 1.3),
        n.home.z + 0.018 * Math.sin(t * 3.4 + n.phase * 0.7));
    }
  };
  place(0, 0);
  frameAsBall(b.root, ORBIT_R * 0.82);

  let time = 0;
  b.every((dt) => {
    time += dt;
    place(dt, time);
    turn.rotation.y = 0.16 * Math.sin(time * 0.3);
  });
  return b.done();
}

export const atom: PrefabDef = { id: 'atom', parts: PARTS, steps: [], build };
