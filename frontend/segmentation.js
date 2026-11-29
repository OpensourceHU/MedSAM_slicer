// The one place where the front end asks for masks.
//
// Server: Kane's POST /volumes/{file}/segment (one slice) and /propagate (many
// slices), which run SAM2. Used when the server lists these routes in its
// /openapi.json. Otherwise (an older backend without SAM2) the fake segmenter
// answers, so the views and tools still work.
//
//   segmentSlice    input:  { slice, points: [[x, y], ...], labels: [1, 0, ...] }  voxel coordinates
//                   output: { slice, width, height, score, mask, detail }
//   propagateFrom   input:  the same prompt + how many slices each way
//                   output: { masks: Map(z -> mask), sliceRange, sliceCount, volumeMl, elapsedMs, mesh }
//
// Every mask here is a Uint8Array(nx * ny), x fastest, 1 = inside: the layout of
// the mask texture. The server sends each mask as a PNG in the orientation of its
// slice images (row 0 = y = ny - 1, the np.rot90 of the backend), so the rows are
// flipped back here.

import { API_BASE } from "./config.js";
import { fakeSegmentSlice, fakePropagate } from "./fake-segmenter.js";

let mode = "fake"; // "server" | "fake"

export function segmenterMode() {
  return mode;
}

// Ask the server once which routes it has. Called by the app at start-up.
export async function detectSegmenter() {
  try {
    const res = await fetch(`${API_BASE}/openapi.json`);
    const spec = res.ok ? await res.json() : {};
    mode = spec.paths?.["/volumes/{filename}/segment"] ? "server" : "fake";
  } catch {
    mode = "fake";
  }
  return mode;
}

async function postJSON(url, body) {
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    // An uncaught server error (e.g. SAM2 checkpoint missing) comes back without CORS
    // headers, so the browser only reports "Failed to fetch".
    throw new Error("no answer from the server; SAM2 may have failed, see the backend terminal");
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
  return res.json();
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

const volumeUrl = (filename, route) => `${API_BASE}/volumes/${encodeURIComponent(filename)}/${route}`;

export async function segmentSlice(prompt, info, filename) {
  if (mode !== "server") {
    const result = await fakeSegmentSlice(prompt, info);
    return { ...result, detail: "fake mask" };
  }
  const [nx, ny] = info.shape;
  const data = await postJSON(volumeUrl(filename, "segment"), prompt);
  const mask = await decodeMaskPng(data.mask_png_base64, nx, ny);
  const timing = data.cache_hit ? `${data.predict_ms} ms (cached)` : `${Math.round(data.encode_ms + data.predict_ms)} ms`;
  return {
    slice: data.slice,
    width: nx,
    height: ny,
    score: data.score,
    mask,
    detail: `predicted IoU ${data.score.toFixed(2)} · ${timing}`,
  };
}

export async function propagateFrom(prompt, info, filename, maxSteps) {
  if (mode !== "server") return fakePropagate(prompt, info, maxSteps);
  const [nx, ny] = info.shape;
  const data = await postJSON(`${volumeUrl(filename, "propagate")}?max_steps=${maxSteps}`, prompt);
  const masks = new Map();
  for (const [z, base64] of Object.entries(data.slices)) {
    masks.set(Number(z), await decodeMaskPng(base64, nx, ny));
  }
  return {
    masks,
    sliceRange: data.slice_range,
    sliceCount: data.slice_count,
    volumeMl: data.volume_ml,
    elapsedMs: data.elapsed_ms,
    mesh: data.mask_mesh,
  };
}
