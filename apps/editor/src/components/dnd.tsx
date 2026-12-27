import type { CatalogEntry, PackKey } from '../api/types.js';
import type { EntryKind } from '../model/keys.js';
import { useClient } from '../store/context.js';

export type DragData =
  | {
      readonly type: 'palette';
      readonly kind: EntryKind;
      readonly entry: CatalogEntry;
      /** A ready-made key from a pack: dropped as is (new id, new place). */
      readonly preset?: PackKey;
      /** After the drop, open the new key's page picker ("Go to page…"). */
      readonly pick?: boolean;
    }
  | {
      readonly type: 'key';
      readonly ki: number;
      /** For the ghost: the preview picture and the body rect in screen pixels. */
      readonly src: string;
      readonly body: { x: number; y: number; w: number; h: number };
      readonly radius: number;
      readonly zoom: number;
    };

export interface DropData {
  readonly col: number;
  readonly row: number;
}

export function DragGhost({ data }: { data: DragData }) {
  const client = useClient();
  if (data.type === 'palette') {
    return (
      <div className="drag-pill">
        {data.entry.icon ? (
          <img src={client.iconUrl(data.entry.icon, 16)} width={16} height={16} alt="" />
        ) : null}
        <span>{data.entry.title}</span>
      </div>
    );
  }
  const { body, zoom, src, radius } = data;
  return (
    <div
      className="ghost-key"
      style={{
        width: body.w * zoom,
        height: body.h * zoom,
        borderRadius: radius * zoom,
        backgroundImage: `url("${src}")`,
        backgroundSize: `${480 * zoom}px ${480 * zoom}px`,
        backgroundPosition: `${-body.x * zoom}px ${-body.y * zoom}px`,
      }}
    />
  );
}
