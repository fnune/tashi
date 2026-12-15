import { describe, expect, it } from "vitest";
import { newEntryId, newMealEntryIds } from "./entry-ids.js";

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("entry ids made in the browser", () => {
  it("are version 4 UUIDs, which the server accepts", () => {
    expect(newEntryId()).toMatch(UUID_V4);
  });

  it("differ for the meal and its insulin", () => {
    const ids = newMealEntryIds();
    expect(ids.meal_entry_id).not.toBe(ids.insulin_entry_id);
  });
});
