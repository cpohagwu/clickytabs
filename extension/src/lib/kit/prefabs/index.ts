/**
 * Every prefab the catalog lists (backend/src/clicky/kit/catalog.py). A unit test checks that ids, part names and
 * steps here equal the catalog's, and that every part has something to light up.
 */
import type { PrefabId } from '../catalog.gen';
import type { KitModel } from '../model';
import { animalCell } from './animal-cell';
import { atom } from './atom';
import { dna } from './dna';
import { earthLayers } from './earth-layers';
import { electricMotor } from './electric-motor';
import { fourStrokeEngine } from './four-stroke-engine';
import { gearTrain } from './gear-train';
import { jetEngine } from './jet-engine';
import { neuralNetwork } from './neural-network';
import { neuron } from './neuron';
import { solarSystem } from './solar-system';

export interface PrefabDef {
  readonly id: PrefabId;
  readonly parts: readonly string[];
  readonly steps: readonly string[];
  build(): KitModel;
}

export const PREFAB_DEFS: Readonly<Record<PrefabId, PrefabDef>> = Object.fromEntries(
  [fourStrokeEngine, jetEngine, electricMotor, gearTrain, solarSystem, earthLayers, atom, dna, animalCell, neuron,
    neuralNetwork].map((def) => [def.id, def]),
) as Record<PrefabId, PrefabDef>;

export function prefabDef(id: string): PrefabDef | null {
  return (PREFAB_DEFS as Record<string, PrefabDef>)[id] ?? null;
}
