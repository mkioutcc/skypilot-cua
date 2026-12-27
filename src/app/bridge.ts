import type { FromBar, FromOverlay, Reply, ToMain } from './messages.js';

export type Bridge = {
  send(message: FromBar | FromOverlay): void;
  audio(samples: Float32Array, id: number): void;
  ask(message: ToMain): Promise<Reply>;
  on(handle: (message: never) => void): void;
};
declare global {
  var sky: Bridge;
}

export function find<T extends Element>(id: string, kind: new () => T): T {
  const found = document.getElementById(id);
  if (!(found instanceof kind)) throw new Error(`Missing #${id}`);
  return found;
}
