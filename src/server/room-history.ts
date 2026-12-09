import type { Message, Room, RoomHistoryPage } from '../shared/types.js';
import { imageWithStorage } from './image-storage.js';
import { projectMessageReasoning } from './reasoning-storage.js';
import type { Store } from './store.js';

export const ROOM_HISTORY_PAGE_SIZE = 100;

function problem(message: string, statusCode: number): never {
  throw Object.assign(new Error(message), { statusCode });
}

/** Query a bounded page directly from SQLite. Use the same ordering as Store.list. */
export function readRoomHistoryPage(
  store: Store,
  roomId: string,
  before?: string,
  limit = ROOM_HISTORY_PAGE_SIZE,
): RoomHistoryPage {
  const room = store.get<Room>('rooms', roomId);
  if (!room) problem('Room not found.', 404);
  if (room.deletion) problem('Room is being deleted.', 409);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > ROOM_HISTORY_PAGE_SIZE)
    problem('Invalid history page size.', 400);
  let rows: { data: string }[];
  if (before !== undefined) {
    const cursor = store.db.prepare(
      "SELECT created_at,rowid FROM objects WHERE kind='messages' AND id=? AND json_extract(data,'$.roomId')=?",
    ).get(before, roomId) as { created_at: string; rowid: number } | undefined;
    if (!cursor) problem('The history cursor no longer exists in this room. Reload history.', 409);
    rows = store.db.prepare(
      "SELECT data FROM objects WHERE kind='messages' AND json_extract(data,'$.roomId')=? AND (created_at<? OR (created_at=? AND rowid<?)) ORDER BY created_at DESC,rowid DESC LIMIT ?",
    ).all(roomId, cursor.created_at, cursor.created_at, cursor.rowid, limit + 1) as { data: string }[];
  } else {
    rows = store.db.prepare(
      "SELECT data FROM objects WHERE kind='messages' AND json_extract(data,'$.roomId')=? ORDER BY created_at DESC,rowid DESC LIMIT ?",
    ).all(roomId, limit + 1) as { data: string }[];
  }
  const hasMore = rows.length > limit;
  const messages = rows.slice(0, limit).reverse().map((row) => {
    const message = projectMessageReasoning(store, JSON.parse(row.data) as Message, true);
    return message.attachments?.length
      ? { ...message, attachments: message.attachments.map((image) => imageWithStorage(store, image)) }
      : message;
  });
  return { messages, hasMore, nextBefore: hasMore ? messages[0]!.id : null };
}
