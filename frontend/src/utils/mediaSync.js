/**
 * Client-side helpers for lightweight asset deduplication and viewport-safe
 * incoming media placement across different screen sizes.
 */

const LARGE_ASSET_THRESHOLD = 2048;
const MAX_KNOWN_ASSET_KEYS = 90;

export function computeAssetKey(value) {
  if (typeof value !== "string" || value.length === 0) return null;
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + (i & 255);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${value.length}-${(h1 >>> 0).toString(36)}-${(h2 >>> 0).toString(36)}`;
}

function trackKnownKey(knownKeysSet, key) {
  if (!knownKeysSet || !key) return;
  if (knownKeysSet.has(key)) {
    knownKeysSet.delete(key);
  }
  knownKeysSet.add(key);
  while (knownKeysSet.size > MAX_KNOWN_ASSET_KEYS) {
    const oldest = knownKeysSet.keys().next().value;
    knownKeysSet.delete(oldest);
  }
}

/**
 * Record all large data-URL assets already received or sent in this room
 * so subsequent drag/zoom/ink updates only transmit compact references.
 */
export function recordKnownAssetsFromItems(knownKeysSet, items) {
  if (!knownKeysSet || !Array.isArray(items)) return;
  for (const item of items) {
    if (typeof item?.src === "string" && item.src.length > LARGE_ASSET_THRESHOLD) {
      trackKnownKey(knownKeysSet, computeAssetKey(item.src));
    }
    if (Array.isArray(item?.files)) {
      for (const fileEntry of item.files) {
        if (
          typeof fileEntry?.src === "string" &&
          fileEntry.src.length > LARGE_ASSET_THRESHOLD
        ) {
          trackKnownKey(knownKeysSet, computeAssetKey(fileEntry.src));
        }
      }
    }
  }
}

function dehydrateAssetObject(knownKeysSet, obj, newKeysOut) {
  if (!obj || typeof obj !== "object") return obj;
  const next = { ...obj };
  if (typeof next.src === "string" && next.src.length > LARGE_ASSET_THRESHOLD) {
    const key = computeAssetKey(next.src);
    if (key && knownKeysSet.has(key)) {
      delete next.src;
      next.srcRef = key;
    } else if (key) {
      newKeysOut.push(key);
    }
  }
  return next;
}

/**
 * Build an outbound payload replacing already-uploaded large base64 strings
 * with compact `srcRef` keys while keeping new assets inline.
 */
export function prepareOutboundBoardItems(knownKeysSet, items) {
  const newKeys = [];
  const list = Array.isArray(items) ? items : [];
  const payloadItems = list.map((item) => {
    const next = dehydrateAssetObject(knownKeysSet, item, newKeys);
    if (Array.isArray(item?.files)) {
      next.files = item.files.map((fileEntry) =>
        dehydrateAssetObject(knownKeysSet, fileEntry, newKeys)
      );
    }
    return next;
  });

  return {
    payloadItems,
    commitSentKeys: () => {
      for (const key of newKeys) {
        trackKnownKey(knownKeysSet, key);
      }
    },
  };
}

/**
 * Keep incoming items at their exact shared geometry when they fit inside the
 * viewer's screen, and scale/clamp only items that would overflow off-screen.
 */
export function fitIncomingBoardItems(
  items,
  viewportW = window.innerWidth,
  viewportH = window.innerHeight,
  fitItemFn
) {
  if (!Array.isArray(items)) return [];
  return items.map((item) => {
    if (!item || typeof fitItemFn !== "function") return item;
    const x = Number(item.x ?? 0);
    const y = Number(item.y ?? 0);
    const w = Number(item.width ?? 0);
    const h = Number(item.height ?? 0);

    const overflows =
      x < 8 ||
      y < 64 ||
      w > viewportW - 24 ||
      h > viewportH - 150 ||
      x + w > viewportW - 8 ||
      y + h > viewportH - 76;

    if (!overflows) return item;
    const patch = fitItemFn(item, viewportW, viewportH);
    return patch ? { ...item, ...patch } : item;
  });
}

/**
 * Merge local items queued before Socket connection finished with authoritative
 * room items already present on the server.
 */
export function mergeUnsyncedBoardItems(serverItems, localItems) {
  const base = Array.isArray(serverItems) ? [...serverItems] : [];
  const existingIds = new Set(base.map((it) => it?.id).filter(Boolean));
  for (const local of Array.isArray(localItems) ? localItems : []) {
    if (local?.id && !existingIds.has(local.id)) {
      base.push(local);
      existingIds.add(local.id);
    }
  }
  return base;
}
