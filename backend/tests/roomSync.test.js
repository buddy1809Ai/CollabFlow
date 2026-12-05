const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { io: createClient } = require("socket.io-client");
const { server, io, roomStates } = require("../server");

function computeTestAssetKey(value) {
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

function waitForEvent(socket, eventName, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(eventName, handler);
      reject(new Error(`Timed out waiting for socket event "${eventName}"`));
    }, timeoutMs);
    const handler = (payload) => {
      clearTimeout(timer);
      resolve(payload);
    };
    socket.once(eventName, handler);
  });
}

async function connectAndJoin(baseUrl, roomId) {
  const client = createClient(baseUrl, {
    transports: ["websocket"],
    forceNew: true,
    reconnection: false,
  });
  await waitForEvent(client, "connect");
  const statePromise = waitForEvent(client, "room-state");
  client.emit("join-room", roomId);
  const initialState = await statePromise;
  return { client, initialState };
}

describe("CollabFlow Room State, Image & Folder Real-Time Sync", () => {
  let baseUrl = "";
  const openClients = [];

  before(async () => {
    await new Promise((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    for (const c of openClients) {
      try {
        c.disconnect();
      } catch {
        // Ignore
      }
    }
    for (const state of roomStates.values()) {
      if (state.cleanupTimer) clearTimeout(state.cleanupTimer);
    }
    roomStates.clear();
    await new Promise((resolve) => io.close(resolve));
  });

  it("1. Syncs live images and folders to connected peers and late joiners", async () => {
    const roomId = "room-live-and-late";
    const fakeImgSrc = "data:image/webp;base64," + "A".repeat(4500);
    const fakeFolderImgSrc = "data:image/webp;base64," + "B".repeat(4500);

    const { client: peerA, initialState: initA } = await connectAndJoin(baseUrl, roomId);
    const { client: peerB } = await connectAndJoin(baseUrl, roomId);
    openClients.push(peerA, peerB);
    assert.equal(initA.hasState, false);

    const peerBSyncPromise = waitForEvent(peerB, "sync-board-items");

    const boardItems = [
      {
        id: "img-1",
        kind: "image",
        title: "architecture.webp",
        src: fakeImgSrc,
        x: 120,
        y: 140,
        width: 400,
        height: 300,
      },
      {
        id: "folder-1",
        kind: "folder",
        title: "SystemDocs",
        x: 560,
        y: 140,
        width: 340,
        height: 360,
        files: [
          {
            id: "fentry-1",
            kind: "image",
            name: "diagram.webp",
            relativePath: "SystemDocs/diagram.webp",
            src: fakeFolderImgSrc,
          },
          {
            id: "fentry-2",
            kind: "doc",
            name: "notes.txt",
            relativePath: "SystemDocs/notes.txt",
            plainText: "API Gateway -> Service -> DB",
          },
        ],
      },
    ];

    peerA.emit("draw-line", {
      roomId,
      prevX: 10,
      prevY: 10,
      currX: 50,
      currY: 50,
      color: "#2563eb",
      width: 4,
    });
    peerA.emit("sync-board-items", { roomId, items: boardItems });

    const bPayload = await peerBSyncPromise;
    assert.equal(bPayload.roomId, roomId);
    assert.equal(bPayload.items.length, 2);
    assert.equal(bPayload.items[0].src, fakeImgSrc);
    assert.equal(bPayload.items[1].files[0].src, fakeFolderImgSrc);

    // Late joiner (or refreshed browser) opens shared room link later
    const { client: peerC, initialState: initC } = await connectAndJoin(baseUrl, roomId);
    openClients.push(peerC);
    assert.equal(initC.hasState, true);
    assert.equal(initC.boardItems.length, 2);
    assert.equal(initC.boardItems[0].src, fakeImgSrc);
    assert.equal(initC.boardItems[1].kind, "folder");
    assert.equal(initC.boardItems[1].files.length, 2);
    assert.equal(initC.boardItems[1].files[0].src, fakeFolderImgSrc);
    assert.equal(initC.canvasOps.length, 1);
    assert.equal(initC.canvasOps[0].kind, "line");
  });

  it("2. Rehydrates lightweight srcRef asset updates and requests full sync on missing cache ref", async () => {
    const roomId = "room-asset-ref";
    const bigSrc = "data:image/webp;base64," + "Z".repeat(5200);
    const assetKey = computeTestAssetKey(bigSrc);

    const { client: peerA } = await connectAndJoin(baseUrl, roomId);
    const { client: peerB } = await connectAndJoin(baseUrl, roomId);
    openClients.push(peerA, peerB);

    const firstSync = waitForEvent(peerB, "sync-board-items");
    peerA.emit("sync-board-items", {
      roomId,
      items: [{ id: "img-ref-1", kind: "image", title: "pic.webp", src: bigSrc, x: 50, y: 80 }],
    });
    await firstSync;

    // PeerA drags image: sends compact srcRef instead of full base64 string
    const movedSync = waitForEvent(peerB, "sync-board-items");
    peerA.emit("sync-board-items", {
      roomId,
      items: [{ id: "img-ref-1", kind: "image", title: "pic.webp", srcRef: assetKey, x: 260, y: 190 }],
    });
    const hydratedMoved = await movedSync;
    assert.equal(hydratedMoved.items[0].x, 260);
    assert.equal(hydratedMoved.items[0].src, bigSrc);
    assert.equal(hydratedMoved.items[0].srcRef, undefined);

    // Unknown srcRef triggers request-full-board-items back to sender cleanly
    const recoveryReq = waitForEvent(peerA, "request-full-board-items");
    peerA.emit("sync-board-items", {
      roomId,
      items: [{ id: "img-missing", kind: "image", title: "lost.webp", srcRef: "missing-key-999" }],
    });
    const reqData = await recoveryReq;
    assert.equal(reqData.roomId, roomId);
  });

  it("3. Isolates rooms, clears state on clear-canvas, and accepts >10MB buffer payloads", async () => {
    const room1 = "room-clear-check";
    const room2 = "room-isolated-other";
    const largeImageSrc = "data:image/webp;base64," + "M".repeat(11_500_000);

    const { client: p1 } = await connectAndJoin(baseUrl, room1);
    const { client: p2 } = await connectAndJoin(baseUrl, room1);
    const { client: outsider, initialState: outsiderInit } = await connectAndJoin(baseUrl, room2);
    openClients.push(p1, p2, outsider);
    assert.equal(outsiderInit.hasState, false);

    const largeSyncPromise = waitForEvent(p2, "sync-board-items", 8000);
    p1.emit("sync-board-items", {
      roomId: room1,
      items: [{ id: "big-1", kind: "image", title: "huge.png", src: largeImageSrc, x: 10, y: 70 }],
    });
    const largeReceived = await largeSyncPromise;
    assert.equal(largeReceived.items[0].src.length, largeImageSrc.length);

    const clearedPromise = waitForEvent(p2, "clear-canvas");
    p1.emit("clear-canvas", { roomId: room1 });
    await clearedPromise;

    const { client: lateAfterClear, initialState: afterClearInit } = await connectAndJoin(
      baseUrl,
      room1
    );
    openClients.push(lateAfterClear);
    assert.equal(afterClearInit.hasState, true);
    assert.equal(afterClearInit.boardItems.length, 0);
    assert.equal(afterClearInit.canvasOps.length, 0);

    const { client: room2Check, initialState: r2State } = await connectAndJoin(baseUrl, room2);
    openClients.push(room2Check);
    assert.equal(r2State.hasState, false);
    assert.equal(r2State.boardItems.length, 0);
  });
});
