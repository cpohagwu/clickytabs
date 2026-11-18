/**
 * Stands in for the canvas element OrbitControls listens to inside a Worker: it receives the pointer, wheel and key
 * events the sandbox page forwards, and acts as its own ownerDocument (OrbitControls adds pointermove/up listeners
 * there). Used by scenes and by the kit.
 */
import * as THREE from 'three';

import type { ForwardedEvent } from './types';

export class ElementProxy extends THREE.EventDispatcher<Record<string, Record<string, unknown>>> {
  clientWidth = 1;
  clientHeight = 1;
  readonly style: { cursor: string; touchAction: string };
  readonly ownerDocument = this;

  constructor(onCursor: (value: string) => void) {
    super();
    let cursor = 'auto';
    this.style = {
      get cursor() {
        return cursor;
      },
      set cursor(value: string) {
        cursor = value;
        onCursor(value);
      },
      touchAction: 'none',
    };
  }

  getRootNode(): this {
    return this;
  }

  getBoundingClientRect(): DOMRect {
    const { clientWidth: width, clientHeight: height } = this;
    return { left: 0, top: 0, x: 0, y: 0, width, height, right: width, bottom: height, toJSON: () => ({}) } as DOMRect;
  }

  setPointerCapture(): void {}
  releasePointerCapture(): void {}
  hasPointerCapture(): boolean {
    return false;
  }
  focus(): void {}

  forward(event: ForwardedEvent): void {
    const synthetic = {
      ...event,
      pageX: event.clientX,
      pageY: event.clientY,
      preventDefault() {},
      stopPropagation() {},
    };
    this.dispatchEvent(synthetic as never);
  }
}
