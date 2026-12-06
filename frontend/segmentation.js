// The one place where the front end talks to the segmenter (SAM2 on Kane's server).
//
// At start-up the app asks the server once which routes it has (its /openapi.json):
//   /volumes/{file}/segment           one slice from clicks                (pull request #2)
//   /volumes/{file}/propagate         many slices, one long request         (pull request #2)
//   /volumes/{file}/propagate/stream  many slices, one per line, + Cancel   (docs/api-proposal.md)
// Without /segment (an older backend) the fake segmenter answers, so the views and tools still work.
//
//   segmentSlice    input:  { slice, points: [[x, y], ...], labels: [1, 0, ...] }  voxel coordinates
//                   output: { slice, width, height, score, mask, detail }
//   propagateFrom   input:  the same prompt, slices each way, { signal, onSlice, onProgress }
//                   calls:  onSlice(z, mask) for every slice that arrives,
//                           onProgress(done, total), with null, null when the server gives no progress
//                   output: { sliceRange, sliceCount, volumeMl, elapsedMs, mesh }
//                   Cancel: abort the signal; slices that already arrived stay
//
// Every mask here is a Uint8Array(nx * ny), x fastest, 1 = inside: the layout of the mask
// texture. The server sends each mask as a PNG in the orientation of its slice images
// (row 0 = y = ny - 1, the np.rot90 of the backend), so the rows are flipped back here.

import { API_BASE } from "./config.js";
import { fakeSegmentSlice, fakePropagate } from "./fake-segmenter.js";

const ROUTES = {
  segment: "/volumes/{filename}/segment",
  propagate: "/volumes/{filename}/propagate",
  stream: "/volumes/{filename}/propagate/stream",
  exportMask: "/volumes/{filename}/export",
};

// Which routes the server has: { segment, propagate, stream, exportMask }, all false until checked.
const server = { segment: false, propagate: false, stream: false, exportMask: false };

export function serverRoutes() {
  return { ...server };
}

export function segmenterMode() {
  return server.segment ? "server" : "fake";
}

// Ask the server once which routes it has. Called by the app at start-up.
export async function detectSegmenter() {
  let paths = {};
  try {
    const res = await fetch(`${API_BASE}/openapi.json`);
    if (res.ok) paths = (await res.json()).paths ?? {};
  } catch {
    // server not reachable: everything stays fake
  }
  for (const [key, path] of Object.entries(ROUTES)) server[key] = Boolean(paths[path]);
  return segmenterMode();
}

export const volumeUrl = (filename, route) => `${API_BASE}/volumes/${encodeURIComponent(filename)}/${route}`;

// An uncaught server error (e.g. SAM2 checkpoint missing) comes back without CORS headers,
// so the browser only reports "Failed to fetch".
const NO_ANSWER = "no answer from the server; SAM2 may have failed, see the backend terminal";

async function post(url, body, signal) {
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    if (err.name === "AbortError") throw err;
    throw new Error(NO_ANSWER);
  }
  if (!res.ok) {
    let detail = "";
    try {
      detail = (await res.json()).detail ?? "";
    } catch {
      // no JSON body (e.g. 500 Internal Server Error)
    }
    const where = res.status >= 500 ? "SAM2 error on the server, see the backend terminal" : `HTTP ${res.status}`;
    throw new Error(detail ? `${where}: ${JSON.stringify(detail)}` : where);
  }
  return res;
}

// One reusable canvas for reading PNG pixels.
let pngCanvas = null;

async function decodeMaskPng(base64, nx, ny) {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }), {
    premultiplyAlpha: "none",
    colorSpaceConversion: "none",
  });
  if (bitmap.width !== nx || bitmap.height !== ny) {
    bitmap.close();
    throw new Error(`Mask is ${bitmap.width} x ${bitmap.height}, the slice is ${nx} x ${ny}`);
  }
  if (!pngCanvas || pngCanvas.width !== nx || pngCanvas.height !== ny) {
    pngCanvas = new OffscreenCanvas(nx, ny);
  }
  const ctx = pngCanvas.getContext("2d", { willReadFrequently: true });
  ctx.clearRect(0, 0, nx, ny);
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  const rgba = ctx.getImageData(0, 0, nx, ny).data;

  const mask = new Uint8Array(nx * ny);
  for (let row = 0; row < ny; row++) {
    const y = ny - 1 - row; // PNG row 0 is the top of the picture = the largest y
    for (let x = 0; x < nx; x++) {
      if (rgba[(row * nx + x) * 4 + 3] > 0) mask[y * nx + x] = 1; // alpha > 0 = inside
    }
  }
  return mask;
}

export async function segmentSlice(prompt, info, filename) {
  if (!server.segment) {
    const result = await fakeSegmentSlice(prompt, info);
    return { ...result, detail: "fake mask" };
  }
  const [nx, ny] = info.shape;
  const data = await (await post(volumeUrl(filename, "segment"), prompt)).json();
  const mask = await decodeMaskPng(data.mask_png_base64, nx, ny);
  const timing = data.cache_hit ? `${data.predict_ms} ms (cached)` : `${Math.round(data.encode_ms + data.predict_ms)} ms`;
  return {
    slice: data.slice,
    width: nx,
    height: ny,
    score: data.score,
    mask,
    detail: `predicted IoU ${data.score.toFixed(2)} · ${timing}`,
    cacheHit: Boolean(data.cache_hit),
    serverMs: (data.encode_ms ?? 0) + (data.predict_ms ?? 0),
  };
}

const summaryOf = (data) => ({
  sliceRange: data.slice_range,
  sliceCount: data.slice_count,
  volumeMl: data.volume_ml,
  elapsedMs: data.elapsed_ms,
  mesh: data.mask_mesh ?? null,
});

// Read an NDJSON response line by line (docs/api-proposal.md, section 1).
async function readStream(res, nx, ny, onSlice, onProgress) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let summary = null;
  const handle = async (line) => {
    if (!line.trim()) return;
    const event = JSON.parse(line);
    if (event.type === "start") onProgress?.(0, event.total);
    else if (event.type === "slice") {
      onSlice(event.z, await decodeMaskPng(event.mask_png_base64, nx, ny));
      onProgress?.(event.done, event.total);
    } else if (event.type === "done") summary = summaryOf(event);
    else if (event.type === "error") throw new Error(`SAM2 error on the server: ${event.detail}`);
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let cut;
    while ((cut = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 1);
      await handle(line);
    }
  }
  await handle(buffer);
  if (!summary) throw new Error("the server ended the propagation without a result");
  return summary;
}

export async function propagateFrom(prompt, info, filename, maxSteps, { signal, onSlice, onProgress } = {}) {
  const [nx, ny] = info.shape;
  if (server.stream) {
    const res = await post(`${volumeUrl(filename, "propagate/stream")}?max_steps=${maxSteps}`, prompt, signal);
    return readStream(res, nx, ny, onSlice, onProgress);
  }
  if (server.segment && server.propagate) {
    onProgress?.(null, null); // one long request: no progress until it is done
    const res = await post(`${volumeUrl(filename, "propagate")}?max_steps=${maxSteps}`, prompt, signal);
    const data = await res.json();
    for (const [z, base64] of Object.entries(data.slices)) {
      if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");
      onSlice(Number(z), await decodeMaskPng(base64, nx, ny));
    }
    return summaryOf(data);
  }
  return fakePropagate(prompt, info, maxSteps, { signal, onSlice, onProgress });
}
