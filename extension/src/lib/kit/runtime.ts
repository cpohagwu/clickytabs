/**
 * The kit's renderer, in the scene Worker (init kind "kit"): one long-lived three.js view on a transparent
 * OffscreenCanvas that shows at most one model - a prefab or a build - floating in front of the page.
 *
 * It runs only our own code: prefabs from ./prefabs and builds made of kit shapes. The loop runs while a model is
 * showing; a timer heartbeat keeps the sandbox page's watchdog happy while idle.
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';

import { ElementProxy } from '../scene/element-proxy';
import type { ForwardedEvent } from '../scene/types';
import { BuildAssembly, placeholderModel, Spotlight } from './assemble';
import { addLights, surface } from './materials';
import type { KitModel } from './model';
import { prefabDef } from './prefabs';
import type { KitLabel, KitOp, KitWorkerReply } from './types';

const POP_S = 0.45;                 // a new model grows into place
const MAX_BUILD_LABELS = 10;
const SWAY_RAD = 0.14;              // the camera's slow side-to-side sway, about 8 degrees each way
const SWAY_RATE = 0.21;             // radians of phase per second (a ~30 s cycle)
const LABEL_EVERY_FRAMES = 2;
const FIT_MARGIN = 1.04;

interface Showing {
  modelId: string;
  model: KitModel;
  spotlight: Spotlight;
  assembly: BuildAssembly | null;
  born: number;
  announced: boolean;
  partsSent: number;
}

export interface KitRuntime {
  handle(op: KitOp): void;
  resize(width: number, height: number, dpr: number): void;
  pointer(event: ForwardedEvent): void;
}

/**
 * Compiles the shader programs models use (opaque, translucent, vertex-colored, emissive; lines and points) with the
 * real lights and environment, while nothing is showing: otherwise the first model in a tab waits for compilation
 * (measured: ~600 ms for the first model vs ~40 ms for the next one in software-rendered Chromium).
 */
function warmShaders(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera): void {
  const group = new THREE.Group();
  const geometry = new THREE.SphereGeometry(0.1, 8, 6);
  const colored = geometry.clone();
  colored.setAttribute('color', new THREE.Float32BufferAttribute(new Float32Array(colored.attributes.position!.count * 3), 3));
  const materials = [
    surface(0xffffff), surface(0xffffff, { metalness: 0.9, roughness: 0.3 }),
    surface(0xffffff, { opacity: 0.3 }), surface(0xffffff, { emissive: 0xffffff, emissiveIntensity: 1 }),
    surface(0xffffff, { side: THREE.DoubleSide }),
  ];
  for (const m of materials) group.add(new THREE.Mesh(geometry, m));
  group.add(new THREE.Mesh(colored, surface(0xffffff, { vertexColors: true })));
  group.add(new THREE.Mesh(colored, surface(0xffffff, { vertexColors: true, opacity: 0.8 })));
  group.add(new THREE.LineLoop(geometry, new THREE.LineBasicMaterial({ transparent: true, opacity: 0.4 })));
  group.add(new THREE.Points(geometry, new THREE.PointsMaterial({ size: 0.05 })));
  scene.add(group);
  try {
    renderer.compile(scene, camera);
  } finally {
    scene.remove(group);
    geometry.dispose();
    colored.dispose();
  }
}

export function startKit(init: { canvas: OffscreenCanvas | HTMLCanvasElement; width: number; height: number; dpr: number },
  post: (message: KitWorkerReply | { type: 'cursor'; value: string }) => void): KitRuntime {
  let { width, height } = init;
  const renderer = new THREE.WebGLRenderer({ canvas: init.canvas, antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(init.dpr, 2));
  renderer.setSize(width, height, false);
  renderer.setClearColor(0x000000, 0);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;

  const scene = new THREE.Scene();
  const pmrem = new THREE.PMREMGenerator(renderer);
  // Reflections for metals; small models need no more than 128 px.
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04, 0.1, 100, { size: 128 }).texture;
  pmrem.dispose();
  addLights(scene);

  const camera = new THREE.PerspectiveCamera(38, width / height, 0.05, 400);
  camera.position.set(5, 3.5, 8);
  warmShaders(renderer, scene, camera);
  const element = new ElementProxy((value) => post({ type: 'cursor', value }));
  element.clientWidth = width;
  element.clientHeight = height;
  const controls = new OrbitControls(camera, element as unknown as HTMLElement);
  controls.enableDamping = true;
  controls.enablePan = false;
  // No orbit: models are built to be seen from the front (cutaways, diagrams), so the camera only sways a little
  // around the three-quarter view, which shows depth without turning a cutaway's back to the viewer.
  controls.autoRotate = false;
  let swaying = true;
  let swayFrom = 0;
  let lastSway = 0;

  const clock = new THREE.Clock();
  let showing: Showing | null = null;
  let running = false;
  let frames = 0;
  const up = new THREE.Vector3(0, 1, 0);
  // Where the camera is heading (a new model, or a part being talked about), eased toward every frame.
  const goal = { target: new THREE.Vector3(), distance: 10 };
  const sphere = new THREE.Sphere();
  const scratch = new THREE.Vector3();

  const fit = (model: KitModel, snap: boolean): void => {
    new THREE.Box3().setFromObject(model.root).getBoundingSphere(sphere);
    if (!Number.isFinite(sphere.radius) || sphere.radius <= 0) sphere.set(new THREE.Vector3(), 1);
    const fov = (camera.fov * Math.PI) / 180;
    const aspectFit = Math.min(1, camera.aspect);
    goal.distance = (sphere.radius * FIT_MARGIN) / Math.sin(fov / 2) / Math.max(aspectFit, 0.6);
    goal.target.copy(sphere.center);
    if (snap) {
      const direction = new THREE.Vector3(0.42, 0.24, 1).normalize();
      controls.target.copy(goal.target);
      camera.position.copy(goal.target).addScaledVector(direction, goal.distance);
      camera.near = goal.distance / 100;
      camera.far = goal.distance * 20;
      camera.updateProjectionMatrix();
    }
  };

  const dispose = (): void => {
    if (!showing) return;
    scene.remove(showing.model.root);
    showing.model.root.traverse((object) => {
      const mesh = object as THREE.Mesh;
      if (!mesh.isMesh) return;
      mesh.geometry.dispose();
      for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) m.dispose();
    });
    showing = null;
  };

  const labels = (): void => {
    if (!showing || !showing.spotlight.labels.length) return;
    const out: KitLabel[] = [];
    for (const label of showing.spotlight.labels) {
      const anchor = showing.model.anchor(label.name, scratch);
      if (!anchor) continue;
      anchor.project(camera);
      out.push({
        n: label.n, text: label.text, x: ((anchor.x + 1) / 2) * width, y: ((1 - anchor.y) / 2) * height,
        visible: anchor.z < 1 && Math.abs(anchor.x) <= 1.1 && Math.abs(anchor.y) <= 1.1,
      });
    }
    scratch.copy(controls.target).project(camera);
    post({ type: 'kit.labels', labels: out, cx: ((scratch.x + 1) / 2) * width, cy: ((1 - scratch.y) / 2) * height });
  };

  const frame = (): void => {
    const dt = Math.min(clock.getDelta(), 0.1);
    const t = clock.elapsedTime;
    const current = showing;
    if (current) {
      const age = t - current.born;
      const grow = Math.min(age / POP_S, 1);
      current.model.root.scale.setScalar(0.72 + 0.28 * (1 - (1 - grow) ** 3));
      try {
        current.model.update(dt, t);
      } catch (error) {
        post({ type: 'kit.error', modelId: current.modelId, message: String(error).slice(0, 200) });
      }
      current.spotlight.update(dt, t);
      // Ease the camera toward its goal: target, and distance along the current viewing direction.
      const ease = 1 - Math.exp(-dt * 3);
      controls.target.lerp(goal.target, ease);
      scratch.copy(camera.position).sub(controls.target);
      const distance = scratch.length();
      scratch.setLength(distance + (goal.distance - distance) * ease);
      camera.position.copy(controls.target).add(scratch);
    }
    if (current && swaying) {
      const sway = SWAY_RAD * Math.sin((t - swayFrom) * SWAY_RATE);
      scratch.copy(camera.position).sub(controls.target).applyAxisAngle(up, sway - lastSway);
      camera.position.copy(controls.target).add(scratch);
      lastSway = sway;
    }
    controls.update(dt);
    renderer.render(scene, camera);
    frames += 1;
    if (current && !current.announced) {
      current.announced = true;
      post({ type: 'kit.ready', modelId: current.modelId, parts: [...current.model.parts.keys()] });
    }
    if (current?.assembly && current.assembly.names.length !== current.partsSent) {
      current.partsSent = current.assembly.names.length;
      post({ type: 'kit.parts', modelId: current.modelId, parts: [...current.assembly.names] });
    }
    if (frames % LABEL_EVERY_FRAMES === 0) labels();
  };

  const run = (on: boolean): void => {
    if (on === running) return;
    running = on;
    renderer.setAnimationLoop(on ? frame : null);
    if (!on) renderer.clear();
  };

  const begin = (modelId: string, model: KitModel, assembly: BuildAssembly | null): void => {
    dispose();
    scene.add(model.root);
    model.update(0, clock.elapsedTime);
    showing = { modelId, model, spotlight: new Spotlight(model), assembly, born: clock.elapsedTime, announced: false,
      partsSent: 0 };
    swaying = true;
    swayFrom = clock.elapsedTime;
    lastSway = 0;
    fit(model, true);
    run(true);
  };

  return {
    handle(op) {
      switch (op.op) {
        case 'show': {
          if (op.parts) {                      // a library model: its parts, all at once, labelled as they are named
            const assembly = new BuildAssembly();
            for (const part of op.parts) assembly.add(part);
            begin(op.modelId, assembly.model, assembly);
            return;
          }
          const def = prefabDef(op.prefab);
          if (!def) post({ type: 'kit.error', modelId: op.modelId, message: `unknown model ${op.prefab}` });
          begin(op.modelId, def ? def.build() : placeholderModel(), null);
          return;
        }
        case 'build': {
          const assembly = new BuildAssembly();
          begin(op.modelId, assembly.model, assembly);
          return;
        }
        case 'add': {
          if (!showing?.assembly || showing.modelId !== op.modelId) return;
          if (!showing.assembly.add(op.part)) return;
          showing.spotlight.refresh();
          fit(showing.model, false);
          return;
        }
        case 'part': {
          if (!showing || showing.modelId !== op.modelId) return;
          if (!showing.spotlight.focus(op.name, op.label, clock.elapsedTime)) return;
          // Turn toward the part a little: the goal moves a third of the way to it.
          const anchor = showing.model.anchor(op.name, new THREE.Vector3());
          if (anchor) goal.target.lerp(anchor, 0.35);
          return;
        }
        case 'step':
          if (showing && showing.modelId === op.modelId) showing.model.setStep(op.name);
          return;
        case 'labels': {
          if (!showing?.assembly || showing.modelId !== op.modelId) return;
          let count = 0;
          for (const [name, text] of showing.assembly.labels) {
            if (count >= MAX_BUILD_LABELS) break;
            if (showing.spotlight.label(name, text)) count += 1;
          }
          return;
        }
        case 'dispose':
          dispose();
          run(false);
          return;
      }
    },
    resize(nextWidth, nextHeight, dpr) {
      width = Math.max(1, nextWidth);
      height = Math.max(1, nextHeight);
      element.clientWidth = width;
      element.clientHeight = height;
      renderer.setPixelRatio(Math.min(dpr, 2));
      renderer.setSize(width, height, false);
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
      if (showing) fit(showing.model, false);
    },
    pointer(event) {
      if (event.type === 'pointerdown') swaying = false;     // the user turns it now
      element.forward(event);
    },
  };
}
