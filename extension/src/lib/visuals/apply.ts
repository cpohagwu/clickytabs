/**
 * Routes the brain's note and model directives: `note`/`write` to the note board, `model`/`part`/`step` to the kit,
 * `erase` to both. Pointer directives (point, mark, arrow, path, scroll, clear) are left to the overlay
 * (lib/overlay/directives.ts). Timed like every directive: they fire as the voice reaches them.
 */
import type { KitController } from '../kit/controller';
import type { NoteBoard } from '../notes/store';
import type { Directive } from '../overlay/directives';

export interface Visuals {
  board: NoteBoard;
  kit: KitController;
}

/** True when the directive was a note or model directive (and is handled). */
export function applyVisual(directive: Directive, { board, kit }: Visuals): boolean {
  switch (directive.kind) {
    case 'note':
      board.open(directive);
      return true;
    case 'write':
      board.write(directive);
      return true;
    case 'erase':
      board.erase();
      kit.close();
      return true;
    case 'model':
      kit.show(directive);
      return true;
    case 'part':
      kit.part(directive);
      return true;
    case 'step':
      kit.stage(directive);
      return true;
    default:
      return false;
  }
}
