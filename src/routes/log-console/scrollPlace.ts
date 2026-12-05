/**
 * Persists a log list's scroll position as a stable record key (not a row index),
 * so the same record can be restored after returning from a detail view or reloading.
 *
 * The stored place has a time-to-live: expired places are removed (and pruned from storage)
 * instead of accumulating forever. Any corrupted or incompatible payload is discarded and
 * every read falls back to "no saved place", so the list always starts from the top rather
 * than showing a blank area or throwing.
 */

export const SCROLL_PLACE_STORAGE_KEY =
  "react-window:log-console:scroll-places:v1";
export const SCROLL_PLACE_VERSION = 1;
export const DEFAULT_SCROLL_PLACE_TTL_MS = 30 * 60 * 1000;

// Keep at most this many filter scopes; each write prunes expired entries first.
const MAX_PLACE_SCOPES = 20;

export type ScrollPlaceKey = string | number;

export type ScrollPlace = {
  version: typeof SCROLL_PLACE_VERSION;
  /** Identifies the list/filter context the place belongs to. */
  scope: string;
  /** Stable id of the record the user was looking at (never a row index). */
  key: ScrollPlaceKey;
  /** Distance in pixels from the scroll viewport's top edge to the anchored row's top edge. */
  anchorOffset: number;
  savedAt: number;
  expiresAt: number;
};

export type ScrollPlaceStorage = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

export type SaveScrollPlaceOptions = {
  scope: string;
  key: ScrollPlaceKey;
  anchorOffset: number;
  now?: number;
  ttlMs?: number;
};

/** Returns the browser's localStorage when available and writable, otherwise null (e.g. SSR/private mode). */
export function getBrowserScrollPlaceStorage(): ScrollPlaceStorage | null {
  if (
    typeof window === "undefined" ||
    typeof window.localStorage === "undefined"
  ) {
    return null;
  }
  try {
    const probeKey = "__react_window_scroll_place_probe__";
    window.localStorage.setItem(probeKey, "1");
    window.localStorage.removeItem(probeKey);
    return window.localStorage;
  } catch {
    return null;
  }
}

function isFiniteNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Runtime validation for a persisted record; rejects anything hand-edited, truncated or from another version. */
export function isValidScrollPlace(value: unknown): value is ScrollPlace {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const place = value as Record<string, unknown>;
  return (
    place.version === SCROLL_PLACE_VERSION &&
    typeof place.scope === "string" &&
    place.scope.length > 0 &&
    (typeof place.key === "string" || typeof place.key === "number") &&
    isFiniteNonNegativeNumber(place.anchorOffset) &&
    typeof place.savedAt === "number" &&
    Number.isFinite(place.savedAt) &&
    typeof place.expiresAt === "number" &&
    Number.isFinite(place.expiresAt)
  );
}

type ScrollPlaceEnvelope = {
  version: typeof SCROLL_PLACE_VERSION;
  places: Record<string, ScrollPlace>;
};

function writeEnvelope(
  storage: ScrollPlaceStorage,
  envelope: ScrollPlaceEnvelope
): void {
  storage.setItem(SCROLL_PLACE_STORAGE_KEY, JSON.stringify(envelope));
}

function purgeStorage(storage: ScrollPlaceStorage): void {
  try {
    storage.removeItem(SCROLL_PLACE_STORAGE_KEY);
  } catch {
    // Storage may be unavailable; the in-memory fallback still works for this session.
  }
}

/**
 * Reads all scopes, dropping invalid and expired records and persisting the pruned envelope.
 * Never throws: a corrupt payload causes the whole blob to be removed and an empty map returned.
 */
export function readScrollPlaces(
  storage: ScrollPlaceStorage,
  now: number = Date.now()
): Record<string, ScrollPlace> {
  let raw: string | null;
  try {
    raw = storage.getItem(SCROLL_PLACE_STORAGE_KEY);
  } catch {
    return {};
  }

  if (raw === null) {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    purgeStorage(storage);
    return {};
  }

  if (
    typeof parsed !== "object" ||
    parsed === null ||
    (parsed as ScrollPlaceEnvelope).version !== SCROLL_PLACE_VERSION ||
    typeof (parsed as ScrollPlaceEnvelope).places !== "object" ||
    (parsed as ScrollPlaceEnvelope).places === null
  ) {
    purgeStorage(storage);
    return {};
  }

  const places = (parsed as ScrollPlaceEnvelope).places;
  const result: Record<string, ScrollPlace> = {};
  let changed = false;

  for (const [scope, candidate] of Object.entries(places)) {
    if (
      !isValidScrollPlace(candidate) ||
      candidate.scope !== scope ||
      candidate.expiresAt <= now
    ) {
      changed = true;
      continue;
    }
    result[scope] = candidate;
  }

  if (changed) {
    try {
      writeEnvelope(storage, { version: SCROLL_PLACE_VERSION, places: result });
    } catch {
      // Quota or write failure; the read result is still usable.
    }
  }

  return result;
}

/** Returns the saved place for a scope, or null when missing, expired or corrupt. */
export function loadScrollPlace(
  storage: ScrollPlaceStorage,
  scope: string,
  now: number = Date.now()
): ScrollPlace | null {
  return readScrollPlaces(storage, now)[scope] ?? null;
}

/** Persists (or refreshes) the place for one scope, pruning expired and excess scopes first. */
export function saveScrollPlace(
  storage: ScrollPlaceStorage,
  options: SaveScrollPlaceOptions
): ScrollPlace {
  const now = options.now ?? Date.now();
  const ttlMs = options.ttlMs ?? DEFAULT_SCROLL_PLACE_TTL_MS;
  const anchorOffset = isFiniteNonNegativeNumber(options.anchorOffset)
    ? options.anchorOffset
    : 0;

  const place: ScrollPlace = {
    version: SCROLL_PLACE_VERSION,
    scope: options.scope,
    key: options.key,
    anchorOffset,
    savedAt: now,
    expiresAt: now + Math.max(0, ttlMs)
  };

  const places = readScrollPlaces(storage, now);
  places[options.scope] = place;

  const kept = Object.values(places)
    .sort((a, b) => b.savedAt - a.savedAt)
    .slice(0, MAX_PLACE_SCOPES);
  const envelope: ScrollPlaceEnvelope = {
    version: SCROLL_PLACE_VERSION,
    places: Object.fromEntries(kept.map((entry) => [entry.scope, entry]))
  };

  try {
    writeEnvelope(storage, envelope);
  } catch {
    // Ignore write failures (e.g. storage full or blocked); scrolling must never break because of persistence.
  }

  return place;
}

/** Removes one scope's place (or the whole envelope when no scope is given). */
export function clearScrollPlace(
  storage: ScrollPlaceStorage,
  scope?: string
): void {
  if (scope === undefined) {
    purgeStorage(storage);
    return;
  }
  const places = readScrollPlaces(storage);
  if (!(scope in places)) {
    return;
  }
  delete places[scope];
  try {
    writeEnvelope(storage, { version: SCROLL_PLACE_VERSION, places });
  } catch {
    purgeStorage(storage);
  }
}

/** Clamps a desired scroll offset to the range the browser can actually scroll to. */
export function clampScrollTop(
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number
): number {
  const maxScrollTop = Math.max(
    0,
    (Number.isFinite(scrollHeight) ? scrollHeight : 0) -
      (Number.isFinite(clientHeight) ? clientHeight : 0)
  );
  if (!Number.isFinite(scrollTop)) {
    return 0;
  }
  return Math.min(maxScrollTop, Math.max(0, scrollTop));
}

/** Finds the current index of a stable key; returns -1 when the record is no longer in the (filtered) list. */
export function findKeyIndex(
  keys: readonly ScrollPlaceKey[],
  key: ScrollPlaceKey
): number {
  return keys.indexOf(key);
}
