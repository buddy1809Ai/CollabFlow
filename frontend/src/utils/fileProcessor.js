/**
 * File, image compression, and folder traversal helpers for CollabFlow.
 * Ensures large photos compress cleanly for real-time WebSocket delivery
 * and supports selecting/dropping whole folders of images, PDFs, Word docs, and code files.
 */

export const TEXT_EXTENSIONS = new Set([
  "txt",
  "md",
  "csv",
  "json",
  "js",
  "jsx",
  "ts",
  "tsx",
  "py",
  "java",
  "cpp",
  "c",
  "h",
  "html",
  "css",
  "yml",
  "yaml",
  "xml",
  "sql",
  "sh",
]);

export const IMAGE_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "bmp",
  "svg",
  "avif",
]);

const IGNORED_FOLDERS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  "__pycache__",
  ".cache",
]);

export const MAX_FOLDER_FILES = 24;

export function createMediaId(prefix = "item") {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

export function getFileExtension(name = "") {
  const parts = String(name).toLowerCase().split(".");
  return parts.length > 1 ? parts.pop() : "";
}

export function classifySupportedFile(file) {
  if (!file) return null;
  const ext = getFileExtension(file.name);
  const type = String(file.type || "").toLowerCase();

  if (type === "application/pdf" || ext === "pdf") return "pdf";
  if (
    ext === "docx" ||
    type === "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  ) {
    return "docx";
  }
  if (type.startsWith("image/") || IMAGE_EXTENSIONS.has(ext)) return "image";
  if (type.startsWith("text/") || TEXT_EXTENSIONS.has(ext)) return "text";
  return null;
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => resolve(e.target?.result || "");
    reader.onerror = () => reject(new Error(`Could not read ${file?.name || "file"}`));
    reader.readAsDataURL(file);
  });
}

function loadImageElement(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Could not decode image"));
    img.src = src;
  });
}

function supportsWebpEncode(canvas) {
  try {
    return canvas.toDataURL("image/webp", 0.85).startsWith("data:image/webp");
  } catch {
    return false;
  }
}

/**
 * Compress large raster photos/screenshots so they never stall or exceed WebSocket limits,
 * while leaving small SVGs/GIFs crisp and intact.
 */
export async function compressImageFile(file, { maxDim = 1600, maxDataUrlChars = 650000 } = {}) {
  const rawDataUrl = await readFileAsDataUrl(file);
  if (!rawDataUrl) {
    throw new Error("Empty image data.");
  }

  const img = await loadImageElement(rawDataUrl);
  const origW = Math.max(1, img.naturalWidth || img.width || 1);
  const origH = Math.max(1, img.naturalHeight || img.height || 1);
  const aspectRatio = origW / origH;
  const mime = String(file.type || "").toLowerCase();
  const ext = getFileExtension(file.name);

  if (
    ((mime === "image/svg+xml" || ext === "svg") && rawDataUrl.length <= 500000) ||
    ((mime === "image/gif" || ext === "gif") && rawDataUrl.length <= 1200000) ||
    (rawDataUrl.length <= 240000 && origW <= maxDim && origH <= maxDim)
  ) {
    return { src: rawDataUrl, width: origW, height: origH, aspectRatio };
  }

  const renderScaled = (limitDim, quality) => {
    const scale = Math.min(1, limitDim / Math.max(origW, origH));
    const w = Math.max(1, Math.round(origW * scale));
    const h = Math.max(1, Math.round(origH * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return { src: rawDataUrl, width: origW, height: origH };
    ctx.drawImage(img, 0, 0, w, h);

    if (supportsWebpEncode(canvas)) {
      return { src: canvas.toDataURL("image/webp", quality), width: w, height: h };
    }
    if (mime === "image/png" || ext === "png") {
      return { src: canvas.toDataURL("image/png"), width: w, height: h };
    }
    return { src: canvas.toDataURL("image/jpeg", quality), width: w, height: h };
  };

  let attempt = renderScaled(maxDim, 0.86);
  if (attempt.src.length > maxDataUrlChars) {
    attempt = renderScaled(Math.min(maxDim, 1150), 0.76);
  }
  if (attempt.src.length > maxDataUrlChars * 1.4) {
    const canvas = document.createElement("canvas");
    const scale = Math.min(1, 900 / Math.max(origW, origH));
    canvas.width = Math.max(1, Math.round(origW * scale));
    canvas.height = Math.max(1, Math.round(origH * scale));
    const ctx = canvas.getContext("2d", { alpha: false });
    if (ctx) {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      attempt = {
        src: canvas.toDataURL("image/jpeg", 0.72),
        width: canvas.width,
        height: canvas.height,
      };
    }
  }

  return {
    src: attempt.src,
    width: attempt.width,
    height: attempt.height,
    aspectRatio,
  };
}

function readAllDirectoryEntries(dirReader) {
  return new Promise((resolve, reject) => {
    const collected = [];
    const readNext = () => {
      dirReader.readEntries(
        (batch) => {
          if (!batch || batch.length === 0) {
            resolve(collected);
          } else {
            collected.push(...batch);
            readNext();
          }
        },
        (err) => reject(err)
      );
    };
    readNext();
  });
}

function entryToFile(fileEntry) {
  return new Promise((resolve, reject) => {
    fileEntry.file(resolve, reject);
  });
}

async function collectEntryFiles(entry, prefixPath, outFiles) {
  if (!entry) return;
  if (entry.isFile) {
    const file = await entryToFile(entry);
    outFiles.push({
      file,
      relativePath: prefixPath ? `${prefixPath}/${file.name}` : file.name,
    });
    return;
  }
  if (entry.isDirectory) {
    if (IGNORED_FOLDERS.has(entry.name)) return;
    const reader = entry.createReader();
    const children = await readAllDirectoryEntries(reader);
    const nextPrefix = prefixPath ? `${prefixPath}/${entry.name}` : entry.name;
    for (const child of children) {
      if (outFiles.length >= 80) break;
      await collectEntryFiles(child, nextPrefix, outFiles);
    }
  }
}

/**
 * Synchronously snapshot DataTransferItem entries before awaiting async file reads,
 * so dropped folders and nested files are preserved reliably across browsers.
 */
export function snapshotDroppedItems(dataTransfer) {
  const entries = [];
  const items = Array.from(dataTransfer?.items || []);
  for (const item of items) {
    if (typeof item.webkitGetAsEntry === "function") {
      const entry = item.webkitGetAsEntry();
      if (entry) entries.push(entry);
    }
  }
  const fallbackFiles = Array.from(dataTransfer?.files || []);
  return { entries, fallbackFiles };
}

export async function resolveDroppedEntries(snapshot) {
  const { entries = [], fallbackFiles = [] } = snapshot || {};
  const hasDirectory = entries.some((entry) => entry.isDirectory);

  if (hasDirectory) {
    const outFiles = [];
    for (const entry of entries) {
      await collectEntryFiles(entry, "", outFiles);
    }
    const firstDir = entries.find((entry) => entry.isDirectory);
    return {
      isFolder: true,
      folderName: firstDir?.name || "Shared Folder",
      files: outFiles,
    };
  }

  return {
    isFolder: false,
    folderName: "",
    files: fallbackFiles.map((file) => ({ file, relativePath: file.name })),
  };
}

/**
 * Prepare supported files inside a picked/dropped folder for synced whiteboard sharing.
 */
export async function prepareFolderEntries(
  filesWithPaths,
  { extractDocxText, renderPdfPreview }
) {
  const prepared = [];
  const rawFileMap = {};
  let skippedUnsupported = 0;
  let skippedOverflow = 0;

  for (const entry of filesWithPaths) {
    const file = entry?.file;
    const relativePath = entry?.relativePath || file?.name || "";
    const kind = classifySupportedFile(file);
    if (!kind) {
      skippedUnsupported++;
      continue;
    }
    if (prepared.length >= MAX_FOLDER_FILES) {
      skippedOverflow++;
      continue;
    }

    const entryId = createMediaId("fentry");
    try {
      if (kind === "image") {
        const compressed = await compressImageFile(file, {
          maxDim: 1400,
          maxDataUrlChars: 420000,
        });
        prepared.push({
          id: entryId,
          kind: "image",
          name: file.name,
          relativePath,
          src: compressed.src,
          aspectRatio: compressed.aspectRatio,
          width: compressed.width,
          height: compressed.height,
        });
      } else if (kind === "pdf") {
        let preview = null;
        if (typeof renderPdfPreview === "function") {
          preview = await renderPdfPreview(file);
        }
        rawFileMap[entryId] = file;
        prepared.push({
          id: entryId,
          kind: "pdf",
          name: file.name,
          relativePath,
          src: preview?.src || "",
          aspectRatio: preview?.aspectRatio || 0.7727,
          totalPages: preview?.totalPages || 1,
        });
      } else if (kind === "docx") {
        const extracted =
          typeof extractDocxText === "function" ? await extractDocxText(file) : "";
        const plainText = (extracted || "").trim();
        if (!plainText) {
          skippedUnsupported++;
          continue;
        }
        prepared.push({
          id: entryId,
          kind: "doc",
          name: file.name,
          relativePath,
          plainText: plainText.slice(0, 6000),
        });
      } else if (kind === "text") {
        const plainText = (await file.text()).trim();
        if (!plainText) {
          skippedUnsupported++;
          continue;
        }
        prepared.push({
          id: entryId,
          kind: "doc",
          name: file.name,
          relativePath,
          plainText: plainText.slice(0, 6000),
        });
      }
    } catch (err) {
      console.warn("[Folder Entry Skipped]", relativePath, err?.message || err);
      skippedUnsupported++;
    }
  }

  return {
    entries: prepared,
    rawFileMap,
    skippedUnsupported,
    skippedOverflow,
  };
}
