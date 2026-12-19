/**
 * Keyset cursor for the reviews list. The list is ordered by
 * (created_at DESC, id DESC) of each review's latest version, so the cursor is
 * the (created_at, id) of the last row on the previous page. It's sent to the
 * client as opaque base64url JSON.
 */
export interface ReviewCursor {
  createdAt: Date;
  id: bigint;
}

export class InvalidCursorError extends Error {
  constructor() {
    super("cursor is not valid");
  }
}

export function encodeCursor(cursor: ReviewCursor): string {
  const payload = JSON.stringify({ c: cursor.createdAt.toISOString(), i: cursor.id.toString() });
  return Buffer.from(payload, "utf8").toString("base64url");
}

export function decodeCursor(raw: string): ReviewCursor {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (typeof parsed !== "object" || parsed === null) throw new InvalidCursorError();
    const { c, i } = parsed as { c?: unknown; i?: unknown };
    if (typeof c !== "string" || typeof i !== "string" || !/^\d+$/.test(i)) {
      throw new InvalidCursorError();
    }
    const createdAt = new Date(c);
    if (Number.isNaN(createdAt.getTime())) throw new InvalidCursorError();
    return { createdAt, id: BigInt(i) };
  } catch {
    throw new InvalidCursorError();
  }
}
