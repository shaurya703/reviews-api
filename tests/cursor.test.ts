import { describe, expect, it } from "vitest";
import { decodeCursor, encodeCursor, InvalidCursorError } from "../src/services/cursor";

describe("review cursor", () => {
  it("round-trips created_at and id", () => {
    const cursor = { createdAt: new Date("2026-03-04T05:06:07.089Z"), id: 9_007_199_254_740_993n };
    expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor);
  });

  it.each(["", "not-base64!", Buffer.from("{}").toString("base64url"), Buffer.from('{"c":"nope","i":"1"}').toString("base64url"), Buffer.from('{"c":"2026-01-01T00:00:00Z","i":"-1"}').toString("base64url")])(
    "rejects %j",
    (raw) => {
      expect(() => decodeCursor(raw)).toThrow(InvalidCursorError);
    },
  );
});
