import { describe, expect, test } from "vitest";
import {
  SCROLL_PLACE_STORAGE_KEY,
  SCROLL_PLACE_VERSION,
  clampScrollTop,
  clearScrollPlace,
  findKeyIndex,
  getBrowserScrollPlaceStorage,
  loadScrollPlace,
  readScrollPlaces,
  saveScrollPlace,
  type ScrollPlaceStorage
} from "./scrollPlace";

const NOW = 1_700_000_000_000;
const TTL = 60_000;

function createMemoryStorage(
  initial: Record<string, string> = {}
): ScrollPlaceStorage & {
  map: Map<string, string>;
  failOn: Set<"get" | "set" | "remove">;
} {
  const map = new Map(Object.entries(initial));
  const failOn = new Set<"get" | "set" | "remove">();
  return {
    map,
    failOn,
    getItem(key) {
      if (failOn.has("get")) throw new Error("get blocked");
      return map.has(key) ? (map.get(key) as string) : null;
    },
    setItem(key, value) {
      if (failOn.has("set")) throw new Error("set blocked");
      map.set(key, value);
    },
    removeItem(key) {
      if (failOn.has("remove")) throw new Error("remove blocked");
      map.delete(key);
    }
  };
}

describe("saveScrollPlace / loadScrollPlace", () => {
  test("round-trips a place keyed by stable record id", () => {
    const storage = createMemoryStorage();
    saveScrollPlace(storage, {
      scope: "payment-logs:all:",
      key: "PAY-00012345",
      anchorOffset: 132.5,
      now: NOW,
      ttlMs: TTL
    });

    const place = loadScrollPlace(storage, "payment-logs:all:", NOW + 10_000);
    expect(place).toMatchObject({
      version: SCROLL_PLACE_VERSION,
      scope: "payment-logs:all:",
      key: "PAY-00012345",
      anchorOffset: 132.5,
      savedAt: NOW,
      expiresAt: NOW + TTL
    });
  });

  test("supports numeric keys and coerces invalid offsets to 0", () => {
    const storage = createMemoryStorage();
    saveScrollPlace(storage, {
      scope: "s",
      key: 42,
      anchorOffset: Number.NaN,
      now: NOW
    });
    expect(loadScrollPlace(storage, "s", NOW)?.key).toBe(42);
    expect(loadScrollPlace(storage, "s", NOW)?.anchorOffset).toBe(0);
  });

  test("keeps filter scopes isolated", () => {
    const storage = createMemoryStorage();
    saveScrollPlace(storage, {
      scope: "all",
      key: "a",
      anchorOffset: 10,
      now: NOW
    });
    saveScrollPlace(storage, {
      scope: "error",
      key: "b",
      anchorOffset: 20,
      now: NOW
    });

    expect(loadScrollPlace(storage, "all", NOW)?.key).toBe("a");
    expect(loadScrollPlace(storage, "error", NOW)?.key).toBe("b");
    expect(loadScrollPlace(storage, "missing", NOW)).toBeNull();
  });

  test("refreshing a scope replaces its previous place", () => {
    const storage = createMemoryStorage();
    saveScrollPlace(storage, {
      scope: "s",
      key: "old",
      anchorOffset: 1,
      now: NOW
    });
    saveScrollPlace(storage, {
      scope: "s",
      key: "new",
      anchorOffset: 2,
      now: NOW + 1000
    });

    const places = readScrollPlaces(storage, NOW + 1000);
    expect(Object.keys(places)).toEqual(["s"]);
    expect(places.s.key).toBe("new");
    expect(places.s.savedAt).toBe(NOW + 1000);
  });
});

describe("TTL expiry", () => {
  test("expired places are ignored and pruned from storage", () => {
    const storage = createMemoryStorage();
    saveScrollPlace(storage, {
      scope: "expired",
      key: "x",
      anchorOffset: 1,
      now: NOW,
      ttlMs: TTL
    });
    saveScrollPlace(storage, {
      scope: "fresh",
      key: "y",
      anchorOffset: 2,
      now: NOW + TTL,
      ttlMs: TTL
    });

    const later = NOW + TTL + 1;
    expect(loadScrollPlace(storage, "expired", later)).toBeNull();
    expect(loadScrollPlace(storage, "fresh", later)).not.toBeNull();

    const envelope = JSON.parse(
      storage.map.get(SCROLL_PLACE_STORAGE_KEY) as string
    );
    expect(Object.keys(envelope.places)).toEqual(["fresh"]);
  });

  test("a place exactly at its expiry is treated as expired", () => {
    const storage = createMemoryStorage();
    saveScrollPlace(storage, {
      scope: "s",
      key: "x",
      anchorOffset: 0,
      now: NOW,
      ttlMs: TTL
    });
    expect(loadScrollPlace(storage, "s", NOW + TTL)).toBeNull();
  });

  test("clearScrollPlace removes one scope or the whole envelope", () => {
    const storage = createMemoryStorage();
    const farFuture = NOW + 100 * 365 * 24 * 60 * 60 * 1000;
    saveScrollPlace(storage, {
      scope: "a",
      key: "1",
      anchorOffset: 0,
      now: NOW,
      ttlMs: farFuture - NOW
    });
    saveScrollPlace(storage, {
      scope: "b",
      key: "2",
      anchorOffset: 0,
      now: NOW,
      ttlMs: farFuture - NOW
    });

    clearScrollPlace(storage, "a");
    expect(loadScrollPlace(storage, "a", NOW)).toBeNull();
    expect(loadScrollPlace(storage, "b", NOW + 1000)).not.toBeNull();

    clearScrollPlace(storage);
    expect(storage.map.has(SCROLL_PLACE_STORAGE_KEY)).toBe(false);
  });
});

describe("corruption and failure fallback", () => {
  test("malformed JSON wipes the blob and returns no places", () => {
    const storage = createMemoryStorage({
      [SCROLL_PLACE_STORAGE_KEY]: "{not json"
    });
    expect(readScrollPlaces(storage, NOW)).toEqual({});
    expect(storage.map.has(SCROLL_PLACE_STORAGE_KEY)).toBe(false);
    expect(loadScrollPlace(storage, "anything", NOW)).toBeNull();
  });

  test("wrong envelope version is discarded", () => {
    const storage = createMemoryStorage({
      [SCROLL_PLACE_STORAGE_KEY]: JSON.stringify({ version: 999, places: {} })
    });
    expect(readScrollPlaces(storage, NOW)).toEqual({});
    expect(storage.map.has(SCROLL_PLACE_STORAGE_KEY)).toBe(false);
  });

  test("invalid entries are dropped while valid ones survive", () => {
    const storage = createMemoryStorage({
      [SCROLL_PLACE_STORAGE_KEY]: JSON.stringify({
        version: SCROLL_PLACE_VERSION,
        places: {
          badOffset: {
            version: SCROLL_PLACE_VERSION,
            scope: "badOffset",
            key: "x",
            anchorOffset: -5,
            savedAt: NOW,
            expiresAt: NOW + TTL
          },
          wrongScope: {
            version: SCROLL_PLACE_VERSION,
            scope: "stored-scope",
            key: "x",
            anchorOffset: 0,
            savedAt: NOW,
            expiresAt: NOW + TTL
          },
          good: {
            version: SCROLL_PLACE_VERSION,
            scope: "good",
            key: "ok",
            anchorOffset: 12,
            savedAt: NOW,
            expiresAt: NOW + TTL
          }
        }
      })
    });

    const places = readScrollPlaces(storage, NOW);
    expect(Object.keys(places).sort()).toEqual(["good"]);
  });

  test("storage access throwing never propagates", () => {
    const storage = createMemoryStorage();
    storage.failOn.add("get");
    expect(() => readScrollPlaces(storage, NOW)).not.toThrow();
    expect(loadScrollPlace(storage, "s", NOW)).toBeNull();

    storage.failOn.delete("get");
    storage.failOn.add("set");
    expect(() =>
      saveScrollPlace(storage, {
        scope: "s",
        key: "k",
        anchorOffset: 1,
        now: NOW
      })
    ).not.toThrow();
  });

  test("keeps only the most recently used scopes up to the cap", () => {
    const storage = createMemoryStorage();
    for (let index = 0; index < 25; index++) {
      saveScrollPlace(storage, {
        scope: `scope-${index}`,
        key: String(index),
        anchorOffset: 0,
        now: NOW + index
      });
    }
    const envelope = JSON.parse(
      storage.map.get(SCROLL_PLACE_STORAGE_KEY) as string
    );
    expect(Object.keys(envelope.places)).toHaveLength(20);
    expect(envelope.places["scope-24"]).toBeTruthy();
    expect(envelope.places["scope-0"]).toBeUndefined();
  });

  test("browser localStorage is usable in the jsdom environment", () => {
    const storage = getBrowserScrollPlaceStorage();
    expect(storage).not.toBeNull();
    if (storage) {
      saveScrollPlace(storage, {
        scope: "jsdom",
        key: "k",
        anchorOffset: 3,
        now: NOW
      });
      expect(loadScrollPlace(storage, "jsdom", NOW)?.key).toBe("k");
      clearScrollPlace(storage, "jsdom");
    }
  });
});

describe("clampScrollTop", () => {
  test("clamps into the scrollable range", () => {
    expect(clampScrollTop(5000, 1000, 400)).toBe(600);
    expect(clampScrollTop(-20, 1000, 400)).toBe(0);
    expect(clampScrollTop(300, 1000, 400)).toBe(300);
  });

  test("handles content shorter than the viewport and non-finite input", () => {
    expect(clampScrollTop(100, 300, 400)).toBe(0);
    expect(clampScrollTop(Number.NaN, 1000, 400)).toBe(0);
    expect(clampScrollTop(10, Number.NaN, 400)).toBe(0);
  });
});

describe("findKeyIndex", () => {
  test("resolves a stable key to its current index or -1 when filtered out", () => {
    expect(findKeyIndex(["a", "b", "c"], "b")).toBe(1);
    expect(findKeyIndex(["a", "c"], "b")).toBe(-1);
    expect(findKeyIndex([1, 2, 3], 3)).toBe(2);
  });
});
