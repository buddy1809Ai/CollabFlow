// ============================================================
// CollabFlow - Real-Time Collaborative Whiteboard Backend Server
// Phase 8-10: Shapes Synchronization & AI Multimodal Vision Integration
// Tech Stack: Node.js, Express.js, Socket.io, CORS, dotenv
// ============================================================

const fs = require("fs");
const path = require("path");
const ENV_PATH = path.join(__dirname, ".env");
if (fs.existsSync(ENV_PATH)) {
  require("dotenv").config({ path: ENV_PATH, override: true });
}
const express = require("express");
const http = require("http");
const cors = require("cors");
const { Server } = require("socket.io");

// 1. Initialize Express application
const app = express();
const PORT = process.env.PORT || 5000;

const allowedOrigins = process.env.CORS_ORIGIN
  ? process.env.CORS_ORIGIN.split(",")
      .map((s) => s.trim().replace(/\/+$/, ""))
      .filter(Boolean)
  : "*";

// 2. Middleware setup
app.use(cors({ origin: allowedOrigins }));
// Set JSON body limit to 10mb for full canvas snapshot state broadcasts and base64 exports
app.use(express.json({ limit: "10mb" }));

// 3. Create HTTP server wrapping Express app
const server = http.createServer(app);

// 4. Initialize Socket.io server with CORS configuration (supports both local dev and live frontend URLs)
const io = new Server(server, {
  cors: {
    origin: allowedOrigins,
    methods: ["GET", "POST"],
  },
  maxHttpBufferSize: 5e7, // 50MB buffer for compressed multi-image, folder & PDF board sync payloads
});

// 5. Test API Endpoint (Health check)
app.get("/", (req, res) => {
  res.json({
    status: "online",
    message: "CollabFlow Backend Server is running smoothly!",
    port: PORT,
  });
});

// Helper: Broadcast updated user count for a specific room to all occupants in that room
function broadcastRoomUserCount(roomId) {
  if (!roomId) return;
  const room = io.sockets.adapter.rooms.get(roomId);
  const count = room ? room.size : 0;
  io.to(roomId).emit("user-count", count);
}

// 6. PHASE 10 & 11: Shared Gemini Vision & Fast Diagram Generation Helper
const GEMINI_MODELS = [
  { name: "gemini-flash-lite-latest", disableThinking: false },
  { name: "gemini-3-flash-preview", disableThinking: true },
  { name: "gemini-flash-latest", disableThinking: false },
  { name: "gemini-3.1-flash-lite", disableThinking: true },
];

// Cache fastest working model in-memory so subsequent AI calls skip failing hops
let cachedWorkingModel = null;

function getGeminiApiKey() {
  if (fs.existsSync(ENV_PATH)) {
    require("dotenv").config({ path: ENV_PATH, override: true });
  }
  const key = process.env.GEMINI_API_KEY;
  return key && key.trim() ? key.trim() : null;
}

async function callGeminiWithFallback(contents, generationConfig) {
  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    return {
      ok: false,
      status: 500,
      error:
        "GEMINI_API_KEY is not configured on the backend server. Please add your free GEMINI_API_KEY to backend/.env and restart the server.",
    };
  }

  // Try last known working model first, then fall through remaining models
  const orderedModels = cachedWorkingModel
    ? [
        cachedWorkingModel,
        ...GEMINI_MODELS.filter((m) => m.name !== cachedWorkingModel.name),
      ]
    : GEMINI_MODELS;

  let lastStatus = 500;
  let lastErrorMsg = "Failed to get a response from Gemini API.";

  for (const modelSpec of orderedModels) {
    const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${modelSpec.name}:generateContent?key=${apiKey}`;

    const mergedConfig = { ...(generationConfig || {}) };
    if (modelSpec.disableThinking) {
      mergedConfig.thinkingConfig = { thinkingBudget: 0 };
    } else {
      delete mergedConfig.thinkingConfig;
    }

    const payload = { contents };
    if (Object.keys(mergedConfig).length > 0) {
      payload.generationConfig = mergedConfig;
    }

    try {
      const response = await fetch(geminiUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(8500),
      });

      if (response.ok) {
        const result = await response.json();
        const text = result.candidates?.[0]?.content?.parts?.[0]?.text || "";
        cachedWorkingModel = modelSpec;
        return { ok: true, text, modelUsed: modelSpec.name };
      }

      lastStatus = response.status;
      const errorBody = await response.json().catch(() => ({}));
      lastErrorMsg =
        errorBody.error?.message ||
        `Gemini API returned HTTP status ${response.status} (${response.statusText})`;

      if (![400, 404, 429, 500, 503].includes(response.status)) {
        break;
      }
    } catch (err) {
      lastErrorMsg = err.message || "Gemini request timed out.";
    }
  }

  cachedWorkingModel = null;
  return { ok: false, status: lastStatus, error: lastErrorMsg };
}

// Endpoint A: Analyze whiteboard image and explain diagram
app.post("/api/explain-board", async (req, res) => {
  try {
    const { image } = req.body;
    if (!image || typeof image !== "string") {
      return res.status(400).json({
        success: false,
        error: "Invalid request. Base64 canvas image data is required.",
      });
    }

    const match = image.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/);
    const mimeType = match ? match[1] : "image/png";
    const base64Data = match ? match[2] : image;

    const promptText = `You are an engineering mentor. Analyze this whiteboard drawing or diagram and provide a structured explanation:
1. What is drawn
2. Core concept summary
3. Two key engineering takeaways

Keep the explanation concise and use bullet points.`;

    const t0 = Date.now();
    const result = await callGeminiWithFallback(
      [
        {
          parts: [
            { text: promptText },
            { inline_data: { mime_type: mimeType, data: base64Data } },
          ],
        },
      ],
      { temperature: 0.3, maxOutputTokens: 500 }
    );

    if (!result.ok) {
      return res.status(result.status).json({ success: false, error: result.error });
    }

    return res.json({
      success: true,
      explanation: result.text || "No explanation could be generated for this board.",
      modelUsed: result.modelUsed,
      durationMs: Date.now() - t0,
    });
  } catch (err) {
    console.error("[Backend /api/explain-board Error]", err.message);
    return res.status(500).json({
      success: false,
      error: err.message || "Internal server error while processing image.",
    });
  }
});

// Endpoint B: Generate structured Canvas 2D flowchart/architecture JSON from text prompt
app.post("/api/generate-diagram", async (req, res) => {
  try {
    const { prompt, width = 1200, height = 700 } = req.body;
    if (!prompt || typeof prompt !== "string" || !prompt.trim()) {
      return res.status(400).json({
        success: false,
        error: "Please enter a diagram description (e.g., 'Client -> Load Balancer -> API -> Database').",
      });
    }

    const minX = 100;
    const maxX = Math.max(760, Math.min(width - 100, 1280));
    const minY = 120;
    const maxY = Math.max(480, Math.min(height - 140, 720));

    // Compact prompt + strict output schema + thinking disabled -> sub-2s flowchart JSON
    const diagramPrompt = `Convert "${prompt.trim()}" into a neat horizontal/vertical whiteboard flowchart JSON.
Bounds: X in [${minX},${maxX}], Y in [${minY},${maxY}], boxes ~140x64px with >=45px gap, arrows touching box edges.
Types: "rect","circle","diamond","triangle","arrow","line". Colors: "#1e293b","#2563eb","#16a34a","#9333ea","#d97706","#dc2626".
1-3 word labels, max 13 elements.
Schema: {"title":"Short title","elements":[{"type":"rect","startX":120,"startY":220,"endX":260,"endY":284,"color":"#2563eb","label":"Client"}]}`;

    const t0 = Date.now();
    const result = await callGeminiWithFallback(
      [{ parts: [{ text: diagramPrompt }] }],
      {
        responseMimeType: "application/json",
        temperature: 0.2,
        maxOutputTokens: 850,
      }
    );

    if (!result.ok) {
      return res.status(result.status).json({ success: false, error: result.error });
    }

    let parsed;
    try {
      const cleaned = result.text
        .replace(/^```json\s*/i, "")
        .replace(/^```\s*/i, "")
        .replace(/\s*```$/i, "")
        .trim();
      parsed = JSON.parse(cleaned);
    } catch (parseErr) {
      return res.status(502).json({
        success: false,
        error: "AI returned an unexpected format. Please try rephrasing your prompt.",
      });
    }

    if (!parsed || !Array.isArray(parsed.elements) || parsed.elements.length === 0) {
      return res.status(502).json({
        success: false,
        error: "AI did not generate any diagram elements. Try a clearer flow prompt.",
      });
    }

    return res.json({
      success: true,
      diagram: parsed,
      modelUsed: result.modelUsed,
      durationMs: Date.now() - t0,
    });
  } catch (err) {
    console.error("[Backend /api/generate-diagram Error]", err.message);
    return res.status(500).json({
      success: false,
      error: err.message || "Internal server error while generating diagram.",
    });
  }
});

// Track active presenter ("Explain Mode") & full room board state so late joiners and reconnects sync immediately
const roomExplainers = new Map(); // roomId -> { userId, username }
const roomStates = new Map(); // roomId -> { hasState, boardItems, canvasBaseImage, canvasOps, assets, cleanupTimer }

const MAX_CANVAS_OPS = 8000;
const MAX_ASSETS_PER_ROOM = 100;
const ROOM_IDLE_TTL_MS = 15 * 60 * 1000;

function computeAssetKey(value) {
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

function getOrCreateRoomState(roomId) {
  if (!roomId) return null;
  let state = roomStates.get(roomId);
  if (!state) {
    state = {
      hasState: false,
      boardItems: [],
      canvasBaseImage: null,
      canvasOps: [],
      assets: new Map(),
      cleanupTimer: null,
    };
    roomStates.set(roomId, state);
  } else if (state.cleanupTimer) {
    clearTimeout(state.cleanupTimer);
    state.cleanupTimer = null;
  }
  return state;
}

function scheduleRoomCleanupIfEmpty(roomId) {
  if (!roomId) return;
  const room = io.sockets.adapter.rooms.get(roomId);
  if (room && room.size > 0) return;

  const state = roomStates.get(roomId);
  if (!state || state.cleanupTimer) return;

  state.cleanupTimer = setTimeout(() => {
    const activeRoom = io.sockets.adapter.rooms.get(roomId);
    if (!activeRoom || activeRoom.size === 0) {
      roomStates.delete(roomId);
      roomExplainers.delete(roomId);
    }
  }, ROOM_IDLE_TTL_MS);
  if (typeof state.cleanupTimer.unref === "function") {
    state.cleanupTimer.unref();
  }
}

function cacheRoomAsset(roomState, src) {
  const key = computeAssetKey(src);
  if (!key) return null;
  if (roomState.assets.has(key)) {
    roomState.assets.delete(key);
  }
  roomState.assets.set(key, src);
  while (roomState.assets.size > MAX_ASSETS_PER_ROOM) {
    const oldestKey = roomState.assets.keys().next().value;
    roomState.assets.delete(oldestKey);
  }
  return key;
}

function resolvePayloadAsset(roomState, obj) {
  if (!obj || typeof obj !== "object") return { value: obj, missing: false };
  const next = { ...obj };
  if (typeof next.src === "string" && next.src.length > 0) {
    if (next.src.length > 2048) {
      cacheRoomAsset(roomState, next.src);
    }
    delete next.srcRef;
    return { value: next, missing: false };
  }
  if (typeof next.srcRef === "string" && next.srcRef.length > 0) {
    const cached = roomState.assets.get(next.srcRef);
    if (!cached) {
      return { value: next, missing: true };
    }
    // Refresh LRU order
    roomState.assets.delete(next.srcRef);
    roomState.assets.set(next.srcRef, cached);
    next.src = cached;
    delete next.srcRef;
    return { value: next, missing: false };
  }
  delete next.srcRef;
  return { value: next, missing: false };
}

function ingestAndHydrateBoardItems(roomState, incomingItems) {
  const rawList = Array.isArray(incomingItems) ? incomingItems : [];
  const hydrated = [];
  let missingRefs = false;

  for (const rawItem of rawList) {
    const topRes = resolvePayloadAsset(roomState, rawItem);
    if (topRes.missing) missingRefs = true;
    const item = topRes.value;

    if (item && Array.isArray(item.files)) {
      const hydratedFiles = [];
      for (const f of item.files) {
        const fRes = resolvePayloadAsset(roomState, f);
        if (fRes.missing) missingRefs = true;
        hydratedFiles.push(fRes.value);
      }
      item.files = hydratedFiles;
    }

    hydrated.push(item);
  }

  if (missingRefs) {
    return { missingRefs: true, items: [] };
  }

  roomState.boardItems = hydrated;
  roomState.hasState = true;
  return { missingRefs: false, items: hydrated };
}

function recordCanvasOp(roomId, kind, opData) {
  const roomState = getOrCreateRoomState(roomId);
  if (!roomState || !opData) return;
  roomState.canvasOps.push({ kind, data: opData });
  if (roomState.canvasOps.length > MAX_CANVAS_OPS) {
    roomState.canvasOps.splice(0, roomState.canvasOps.length - MAX_CANVAS_OPS);
  }
  roomState.hasState = true;
}

function clearExplainerIfOwner(socketId, roomId) {
  if (!roomId || !socketId) return;
  const active = roomExplainers.get(roomId);
  if (active && active.userId === socketId) {
    roomExplainers.delete(roomId);
    io.to(roomId).emit("explainer-updated", { explainer: null });
  }
}

// 7. Socket.io Connection & Event Handling
io.on("connection", (socket) => {
  console.log(`[Socket Connected] Client ID: ${socket.id}`);

  // Track which room this client is currently occupying
  let currentRoomId = null;

  // EVENT 1: User joins a specific whiteboard room
  socket.on("join-room", (roomId) => {
    if (!roomId || typeof roomId !== "string") return;

    // If client was previously in a different room, clean up old room presence
    if (currentRoomId && currentRoomId !== roomId) {
      const previousRoomId = currentRoomId;
      clearExplainerIfOwner(socket.id, previousRoomId);
      socket.leave(previousRoomId);
      // Notify old room to remove this client's remote cursor
      socket.to(previousRoomId).emit("cursor-leave", { userId: socket.id });
      broadcastRoomUserCount(previousRoomId);
      scheduleRoomCleanupIfEmpty(previousRoomId);
      console.log(`Client ${socket.id} left room: ${previousRoomId}`);
    }

    currentRoomId = roomId;
    socket.join(roomId);
    console.log(`Client ${socket.id} joined room: ${roomId}`);

    const roomState = getOrCreateRoomState(roomId);

    // Broadcast updated occupant count to everyone inside this room
    broadcastRoomUserCount(roomId);
    // Sync current Explainer Mode status immediately to newly joined user
    socket.emit("explainer-updated", {
      explainer: roomExplainers.get(roomId) || null,
    });
    // Sync existing room drawings, images, folders, PDFs, docs, and notes to the joining user
    socket.emit("room-state", {
      roomId,
      hasState: Boolean(roomState?.hasState),
      boardItems: roomState?.boardItems || [],
      canvasBaseImage: roomState?.canvasBaseImage || null,
      canvasOps: roomState?.canvasOps || [],
    });
  });

  // EVENT 2B: Ephemeral Cursor Quick Reaction Bubbles (1, 2, 3, / custom chat)
  socket.on("cursor-reaction", (data) => {
    const targetRoom = (data && data.roomId) || currentRoomId;
    if (targetRoom && data?.text) {
      socket.to(targetRoom).emit("cursor-reaction", {
        ...data,
        userId: socket.id,
      });
    }
  });

  // EVENT 2C: Toggle Explainer Mode (highlights explainer cursor & enables Watch Mode for peers)
  socket.on("explainer-toggle", (data) => {
    const targetRoom = (data && data.roomId) || currentRoomId;
    if (!targetRoom) return;

    const current = roomExplainers.get(targetRoom);
    if (data?.active) {
      const nextExplainer = {
        userId: socket.id,
        username: (data.username || "Presenter").slice(0, 40),
      };
      roomExplainers.set(targetRoom, nextExplainer);
      io.to(targetRoom).emit("explainer-updated", { explainer: nextExplainer });
    } else if (!current || current.userId === socket.id) {
      roomExplainers.delete(targetRoom);
      io.to(targetRoom).emit("explainer-updated", { explainer: null });
    }
  });

  // EVENT 2: Live cursor movement (broadcast to other users in the SAME room)
  socket.on("cursor-move", (data) => {
    const targetRoom = data.roomId || currentRoomId;
    if (targetRoom) {
      socket.to(targetRoom).emit("cursor-move", {
        userId: socket.id,
        x: data.x,
        y: data.y,
        username: data.username,
        color: data.color,
      });
    }
  });

  // EVENT 3: Mouse leaves canvas surface
  socket.on("cursor-leave", (data) => {
    const targetRoom = (data && data.roomId) || currentRoomId;
    if (targetRoom) {
      socket.to(targetRoom).emit("cursor-leave", { userId: socket.id });
    }
  });

  // EVENT 4: Drawing line event (Scoped strictly to the current room)
  socket.on("draw-line", (data) => {
    const targetRoom = (data && data.roomId) || currentRoomId;
    if (targetRoom) {
      recordCanvasOp(targetRoom, "line", data);
      socket.to(targetRoom).emit("draw-line", data);
    }
  });

  // EVENT 5: Drawing geometric shape event (Phase 8: Scoped strictly to current room)
  socket.on("draw-shape", (data) => {
    const targetRoom = (data && data.roomId) || currentRoomId;
    if (targetRoom) {
      recordCanvasOp(targetRoom, "shape", data);
      socket.to(targetRoom).emit("draw-shape", data);
    }
  });

  // EVENT 5B: Drawing typed text on canvas (Scoped strictly to current room)
  socket.on("draw-text", (data) => {
    const targetRoom = (data && data.roomId) || currentRoomId;
    if (targetRoom) {
      recordCanvasOp(targetRoom, "text", data);
      socket.to(targetRoom).emit("draw-text", data);
    }
  });

  // EVENT 5C: Pinning a live sticky note on canvas (Scoped strictly to current room)
  socket.on("draw-note", (data) => {
    const targetRoom = (data && data.roomId) || currentRoomId;
    if (targetRoom) {
      recordCanvasOp(targetRoom, "note", data);
      socket.to(targetRoom).emit("draw-note", data);
    }
  });

  // EVENT 5D: Live ephemeral laser pointer trail (Scoped strictly to current room)
  socket.on("laser-move", (data) => {
    const targetRoom = (data && data.roomId) || currentRoomId;
    if (targetRoom) {
      socket.to(targetRoom).emit("laser-move", {
        ...data,
        userId: socket.id,
      });
    }
  });

  // EVENT 6: Full canvas state sync on Undo / Redo & Image Import
  // Transmits the restored board snapshot to peers in the same room
  socket.on("sync-canvas-state", (data) => {
    const targetRoom = (data && data.roomId) || currentRoomId;
    if (targetRoom) {
      const roomState = getOrCreateRoomState(targetRoom);
      if (roomState) {
        roomState.canvasBaseImage = data?.imageBase64 || null;
        roomState.canvasOps = [];
        roomState.hasState = true;
      }
      socket.to(targetRoom).emit("sync-canvas-state", {
        roomId: targetRoom,
        imageBase64: data?.imageBase64,
      });
    }
  });

  // EVENT 6B: Sync movable/resizable/deletable board media items (PDF slides, Images, Folders, Word/Code Docs)
  socket.on("sync-board-items", (data) => {
    const targetRoom = (data && data.roomId) || currentRoomId;
    if (!targetRoom) return;
    const roomState = getOrCreateRoomState(targetRoom);
    const result = ingestAndHydrateBoardItems(roomState, data?.items || []);
    if (result.missingRefs) {
      socket.emit("request-full-board-items", { roomId: targetRoom });
      return;
    }
    socket.to(targetRoom).emit("sync-board-items", {
      roomId: targetRoom,
      items: result.items,
    });
  });

  // EVENT 7: Clear canvas event (Scoped strictly to the current room)
  socket.on("clear-canvas", (data) => {
    const targetRoom = (data && data.roomId) || currentRoomId;
    if (targetRoom) {
      const roomState = getOrCreateRoomState(targetRoom);
      if (roomState) {
        roomState.canvasBaseImage = null;
        roomState.canvasOps = [];
        roomState.boardItems = [];
        roomState.hasState = true;
      }
      socket.to(targetRoom).emit("clear-canvas", { roomId: targetRoom });
    }
  });

  // EVENT 8: Disconnect handler
  socket.on("disconnect", () => {
    console.log(`[Socket Disconnected] Client ID: ${socket.id}`);
    if (currentRoomId) {
      const leftRoomId = currentRoomId;
      clearExplainerIfOwner(socket.id, leftRoomId);
      socket.to(leftRoomId).emit("cursor-leave", { userId: socket.id });
      // Clean up room occupant count & schedule idle room cleanup
      setTimeout(() => {
        broadcastRoomUserCount(leftRoomId);
        scheduleRoomCleanupIfEmpty(leftRoomId);
      }, 100);
    }
  });
});

// 8. Start server listener when run directly (allows automated Socket.io tests to import server/io cleanly)
if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`===============================================`);
    console.log(`🚀 CollabFlow Backend running at http://localhost:${PORT}`);
    console.log(`📡 Socket.io ready for multi-tenant collaboration`);
    console.log(`✨ AI Board Explainer route active at /api/explain-board`);
    console.log(`===============================================`);
  });
}

module.exports = { app, server, io, roomStates, roomExplainers };
