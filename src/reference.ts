import { StepError } from './contract.js';
import type { Frame } from './view.js';
import type { Surface, WindowTarget, World } from './world.js';

export type ReferenceImage = Pick<Frame, 'width' | 'height' | 'data' | 'mimeType'> & { name: string };

function bound(view: Surface | undefined, target: WindowTarget) {
  const now = view?.target;
  return view?.primaryDisplay === undefined && now?.pid === target.pid && now.window_id === target.window_id;
}

/** Only an existing background window can opt into comparison. It never becomes
 * the action surface, and no secondary element refs enter the primary map. */
export function canCompare(world: World, active: string, frame: Frame, name: string) {
  const main = world.views.get(active), other = world.views.get(name);
  return world.kind === 'window' && !world.pageOnly && !frame.screen && !!frame.data &&
    active !== '@cua' && active !== name && main?.primaryDisplay === undefined && other?.primaryDisplay === undefined &&
    !!main?.target && frame.window === main.target.window_id && !!other?.reference &&
    (other.target ? main.target.window_id !== other.target.window_id : !!other.resolveReference);
}

export function comparison(world: World, active: string, frame: Frame, name: string) {
  const main = world.views.get(active), other = world.views.get(name);
  const primary = main?.target, secondary = other?.target;
  if (!primary || !other?.reference || !canCompare(world,active,frame,name)) {
    throw new StepError('Peek needs another listed read-only window. Inspect the current view or switch to an available view.');
  }
  const a = { ...primary }, b = secondary && { ...secondary };
  const matches = () => world.views.get(active) === main && world.views.get(name) === other &&
    bound(main,a) && (b ? bound(other,b) : !other.target && other.primaryDisplay === undefined);
  return {
    valid(alias: string, now: Frame) {
      return alias === active && now.document === frame.document && matches() && canCompare(world,active,now,name);
    },
    async read(signal: AbortSignal): Promise<ReferenceImage | undefined> {
      signal.throwIfAborted();
      if (!matches()) return;
      const target = b ?? await other.resolveReference?.(signal);
      signal.throwIfAborted();
      if (!target || target.window_id === a.window_id || !matches()) return;
      const image = await other.reference?.(signal,target);
      if (!b && image) {
        const after = await other.resolveReference?.(signal);
        if (after?.pid !== target.pid || after.window_id !== target.window_id) return;
      }
      signal.throwIfAborted();
      if (!image || image.screen || image.window !== target.window_id || !matches() || !image.data ||
          image.width <= 0 || image.height <= 0 || !['image/png','image/jpeg','image/webp'].includes(image.mimeType)) return;
      const { width, height, data, mimeType } = image;
      return { name, width, height, data, mimeType };
    },
  };
}
