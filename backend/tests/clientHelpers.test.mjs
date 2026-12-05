import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  computeAssetKey,
  fitIncomingBoardItems,
  mergeUnsyncedBoardItems,
  prepareOutboundBoardItems,
  recordKnownAssetsFromItems,
} from "../../frontend/src/utils/mediaSync.js";
import {
  classifySupportedFile,
  prepareFolderEntries,
  resolveDroppedEntries,
  snapshotDroppedItems,
} from "../../frontend/src/utils/fileProcessor.js";
import { fitItemToViewport } from "../../frontend/src/utils/mediaGeometry.js";

describe("CollabFlow Client Media Sync & Folder Helpers", () => {
  it("1. Elides large assets on repeated syncs and records received asset keys", () => {
    const known = new Set();
    const bigSrc = "data:image/webp;base64," + "K".repeat(4000);
    const items = [
      {
        id: "folder-1",
        kind: "folder",
        title: "Docs",
        files: [{ id: "f1", kind: "image", name: "a.webp", src: bigSrc }],
      },
    ];

    const firstOut = prepareOutboundBoardItems(known, items);
    assert.equal(firstOut.payloadItems[0].files[0].src, bigSrc);
    assert.equal(firstOut.payloadItems[0].files[0].srcRef, undefined);
    firstOut.commitSentKeys();

    const secondOut = prepareOutboundBoardItems(known, items);
    assert.equal(secondOut.payloadItems[0].files[0].src, undefined);
    assert.equal(secondOut.payloadItems[0].files[0].srcRef, computeAssetKey(bigSrc));

    const peerKnown = new Set();
    recordKnownAssetsFromItems(peerKnown, items);
    assert.equal(peerKnown.has(computeAssetKey(bigSrc)), true);
  });

  it("2. Clamps oversized desktop items onto smaller mobile screens without shifting fitted ones", () => {
    const fittedItem = { id: "small", kind: "image", x: 20, y: 120, width: 200, height: 150, aspectRatio: 1.33 };
    const desktopOnlyItem = {
      id: "wide",
      kind: "image",
      x: 720,
      y: 200,
      width: 600,
      height: 400,
      aspectRatio: 1.5,
    };
    const folderItem = { id: "fld", kind: "folder", x: 800, y: 200, width: 340, height: 360 };

    const result = fitIncomingBoardItems([fittedItem, desktopOnlyItem, folderItem], 375, 812, fitItemToViewport);
    assert.equal(result[0].x, 20);
    assert.equal(result[0].width, 200);
    assert.ok(result[1].x + result[1].width <= 375 - 8);
    assert.ok(result[2].x + result[2].width <= 375 - 8);

    const merged = mergeUnsyncedBoardItems([{ id: "a" }], [{ id: "a" }, { id: "b" }]);
    assert.deepEqual(
      merged.map((x) => x.id),
      ["a", "b"]
    );
  });

  it("3. Recursively resolves dropped folders (ignoring node_modules/.git) and prepares mixed folder entries", async () => {
    assert.equal(classifySupportedFile({ name: "photo.JPG", type: "" }), "image");
    assert.equal(classifySupportedFile({ name: "slides.pdf", type: "application/pdf" }), "pdf");
    assert.equal(classifySupportedFile({ name: "notes.docx", type: "" }), "docx");
    assert.equal(classifySupportedFile({ name: "index.js", type: "" }), "text");
    assert.equal(classifySupportedFile({ name: "archive.zip", type: "" }), null);

    const fakeTxtFile = { name: "readme.md", type: "text/markdown", text: async () => "# Hello Collab" };
    const fakePdfFile = { name: "slides.pdf", type: "application/pdf" };
    const fakeIgnoredFile = { name: "dep.js", type: "text/javascript", text: async () => "ignored" };

    const makeFileEntry = (file) => ({
      isFile: true,
      isDirectory: false,
      name: file.name,
      file: (cb) => cb(file),
    });

    const dirEntry = {
      isFile: false,
      isDirectory: true,
      name: "ProjectFolder",
      createReader: () => {
        let called = false;
        return {
          readEntries: (cb) => {
            if (!called) {
              called = true;
              cb([
                makeFileEntry(fakeTxtFile),
                makeFileEntry(fakePdfFile),
                {
                  isFile: false,
                  isDirectory: true,
                  name: "node_modules",
                  createReader: () => ({ readEntries: (c) => c([makeFileEntry(fakeIgnoredFile)]) }),
                },
              ]);
            } else {
              cb([]);
            }
          },
        };
      },
    };

    const snapshot = snapshotDroppedItems({
      items: [{ webkitGetAsEntry: () => dirEntry }],
      files: [],
    });
    const dropped = await resolveDroppedEntries(snapshot);
    assert.equal(dropped.isFolder, true);
    assert.equal(dropped.folderName, "ProjectFolder");
    assert.equal(dropped.files.length, 2);

    const summary = await prepareFolderEntries(dropped.files, {
      extractDocxText: async () => "",
      renderPdfPreview: async () => ({
        src: "data:image/webp;base64,PREVIEW",
        aspectRatio: 0.77,
        totalPages: 4,
      }),
    });

    assert.equal(summary.entries.length, 2);
    assert.equal(summary.entries[0].kind, "doc");
    assert.equal(summary.entries[0].relativePath, "ProjectFolder/readme.md");
    assert.equal(summary.entries[1].kind, "pdf");
    assert.equal(summary.entries[1].totalPages, 4);
    assert.ok(summary.rawFileMap[summary.entries[1].id]);
  });
});
