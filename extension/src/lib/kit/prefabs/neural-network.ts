/**
 * A small feed-forward neural network, left to right: four input nodes, two hidden layers of six, three outputs. Every
 * node connects to every node of the next layer; each connection's thickness and color show its weight (blue
 * positive, orange negative). Signals flow from the inputs to the outputs, lighting the nodes they reach.
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

import { surface } from '../materials';
import { ModelBuilder } from '../model';
import { arrowGeometry } from '../shapes';
import type { PrefabDef } from './index';

const PARTS = ['input-layer', 'hidden-layers', 'output-layer', 'weights', 'neuron'] as const;

const LAYERS = [4, 6, 6, 3];
const LAYER_X = [-3.3, -1.1, 1.1, 3.3];
const SPACING = 0.9;
const NODE_R = 0.3;
const PULSES = 16;
const PULSE_SPEED = 0.75;                 // connections per second
const NEURON = { layer: 1, index: 1 };    // the representative node

const LAYER_COLORS = [0x1f9e55, 0x3262e2, 0x3262e2, 0xe5701f];

/** A cylinder from a to b (its own geometry, with a flat vertex color). */
function rod(a: THREE.Vector3, b: THREE.Vector3, radius: number, color: THREE.Color): THREE.BufferGeometry {
  const direction = b.clone().sub(a);
  const geometry = new THREE.CylinderGeometry(radius, radius, direction.length(), 8, 1, true);
  geometry.deleteAttribute('uv');
  geometry.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), direction.normalize()));
  const middle = a.clone().add(b).multiplyScalar(0.5);
  geometry.translate(middle.x, middle.y, middle.z);
  const colors = new Float32Array((geometry.attributes.position as THREE.BufferAttribute).count * 3);
  for (let i = 0; i < colors.length; i += 3) color.toArray(colors, i);
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return geometry;
}

function build() {
  const b = new ModelBuilder();
  const turn = b.group(null);
  let seed = 31;
  const random = (): number => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };

  // --- Nodes, one mesh each; the representative neuron is also its own part.
  const nodes: THREE.Vector3[][] = LAYERS.map((count, l) =>
    Array.from({ length: count }, (_, i) => new THREE.Vector3(LAYER_X[l]!, ((count - 1) / 2 - i) * SPACING, 0)));
  const nodeMeshes: THREE.Mesh[][] = [];
  nodes.forEach((layer, l) => {
    const part = l === 0 ? 'input-layer' : l === LAYERS.length - 1 ? 'output-layer' : 'hidden-layers';
    nodeMeshes.push(layer.map((p, i) => {
      const mesh = b.mesh(part, new THREE.SphereGeometry(NODE_R, 32, 24), surface(LAYER_COLORS[l]!, { roughness: 0.32, metalness: 0.1 }),
        { parent: turn, at: [p.x, p.y, p.z] });
      if (l === NEURON.layer && i === NEURON.index) {
        b.tag('neuron', mesh);
        b.anchorAt('neuron', mesh);
      }
      return mesh;
    }));
  });
  const top = (l: number): THREE.Mesh => nodeMeshes[l]![0]!;
  b.anchorAt('input-layer', top(0));
  b.anchorAt('output-layer', top(LAYERS.length - 1));
  b.anchorAt('hidden-layers', top(2));

  // --- Weights: every connection, thickness and color by its (fixed, made-up) weight.
  const positive = new THREE.Color(0x3f86e8);
  const negative = new THREE.Color(0xec7a35);
  const rods: THREE.BufferGeometry[] = [];
  const links: { from: [number, number]; to: [number, number] }[] = [];
  for (let l = 0; l < LAYERS.length - 1; l += 1) {
    nodes[l]!.forEach((a, i) => {
      nodes[l + 1]!.forEach((c, j) => {
        const weight = random() * 2 - 1;
        const color = (weight >= 0 ? positive : negative).clone().lerp(new THREE.Color(0xc9d2e3), 0.35 * (1 - Math.abs(weight)));
        rods.push(rod(a, c, 0.012 + 0.03 * Math.abs(weight), color));
        links.push({ from: [l, i], to: [l + 1, j] });
      });
    });
  }
  b.mesh('weights', mergeGeometries(rods), surface(0xffffff, { vertexColors: true, roughness: 0.5 }), { parent: turn });
  const w = nodes[0]![3]!.clone().lerp(nodes[1]![5]!, 0.45);
  b.anchorAt('weights', b.group(null, { parent: turn, at: [w.x, w.y, w.z] }));

  // --- Data in and out: arrows into each input and out of each output (decor).
  const arrowLook = new THREE.MeshBasicMaterial({ color: 0x8f9bb3 });
  const arrows: THREE.BufferGeometry[] = [];
  for (const p of nodes[0]!) arrows.push(arrowGeometry(0.6, 0.035).rotateZ(-Math.PI / 2).translate(p.x - 0.75, p.y, 0));
  for (const p of nodes[LAYERS.length - 1]!) arrows.push(arrowGeometry(0.6, 0.035).rotateZ(-Math.PI / 2).translate(p.x + 0.75, p.y, 0));
  const arrowMesh = b.mesh(null, mergeGeometries(arrows.map((g) => {
    g.deleteAttribute('uv');
    return g;
  })), arrowLook, { parent: turn });
  arrowMesh.userData.kitDecor = true;

  // --- Signals: pulses hop from layer to layer along the connections; a ring pings around a node when one arrives
  // (decor; a ring, so the node itself keeps its color).
  const halos = nodes.map((layer) => layer.map((p) => {
    const halo = b.mesh(null, new THREE.TorusGeometry(NODE_R * 1.3, 0.035, 8, 40),
      new THREE.MeshBasicMaterial({ color: 0xffb81f, transparent: true, opacity: 0, depthWrite: false }), { parent: turn, at: [p.x, p.y, p.z] });
    halo.userData.kitDecor = true;
    return halo;
  }));
  const glow = nodes.map((layer) => layer.map(() => 0));
  const pulseMesh = new THREE.InstancedMesh(new THREE.SphereGeometry(0.11, 14, 10), new THREE.MeshBasicMaterial({ color: 0xffb000 }), PULSES);
  pulseMesh.userData.kitDecor = true;
  pulseMesh.frustumCulled = false;
  turn.add(pulseMesh);
  const outgoing = (l: number, i: number): number[] =>
    links.flatMap((link, k) => (link.from[0] === l && link.from[1] === i ? [k] : []));
  const pulses = Array.from({ length: PULSES }, (_, k) => {
    const start = Math.floor(random() * LAYERS[0]!);
    const choices = outgoing(0, start);
    return { link: choices[Math.floor(random() * choices.length)]!, u: ((k / PULSES) * 3) % 1 };
  });
  const matrix = new THREE.Matrix4();
  const at = new THREE.Vector3();
  const step = (dt: number): void => {
    pulses.forEach((pulse, k) => {
      pulse.u += PULSE_SPEED * dt;
      if (pulse.u >= 1) {
        const link = links[pulse.link]!;
        glow[link.to[0]]![link.to[1]] = 1;
        let next = outgoing(link.to[0], link.to[1]);
        if (!next.length) next = outgoing(0, Math.floor(random() * LAYERS[0]!));   // reached an output: start over
        pulse.link = next[Math.floor(random() * next.length)]!;
        pulse.u -= 1;
      }
      const link = links[pulse.link]!;
      at.copy(nodes[link.from[0]]![link.from[1]]!).lerp(nodes[link.to[0]]![link.to[1]]!, pulse.u);
      at.z += 0.02;
      const size = Math.min(1, pulse.u * 6, (1 - pulse.u) * 6) * 0.7 + 0.3;
      pulseMesh.setMatrixAt(k, matrix.makeScale(size, size, size).setPosition(at));
    });
    pulseMesh.instanceMatrix.needsUpdate = true;
    glow.forEach((layer, l) => layer.forEach((g, i) => {
      layer[i] = Math.max(0, g - dt * 1.6);
      const halo = halos[l]![i]!;
      (halo.material as THREE.MeshBasicMaterial).opacity = 0.9 * layer[i]!;
      halo.scale.setScalar(1 + 0.45 * (1 - layer[i]!));
    }));
  };
  step(0);

  let time = 0;
  b.every((dt) => {
    time += dt;
    step(dt);
    turn.rotation.y = 0.28 * Math.sin(time * 0.25);
  });
  return b.done();
}

export const neuralNetwork: PrefabDef = { id: 'neural-network', parts: PARTS, steps: [], build };
