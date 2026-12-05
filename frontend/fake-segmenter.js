// Stand-in for SAM2 when the server has no /segment route (an older backend).
//
// Takes the points of one axial slice ({slice, points, labels}, voxel coordinates)
// and after about 100 ms returns a mask in the same shape as the server answer:
//   { slice, width, height, score, mask }   mask: Uint8Array(width * height), x fastest,
//                                            1 = inside, 0 = outside
// The fake mask is a disc of 12 mm around every include point, minus a disc of 6 mm
// around every exclude point. Discs are round in millimetres, so voxel spacing counts.
// Fake propagation repeats this on the slices above and below with shrinking discs
// (a ball), and has no 3D mesh.

const INCLUDE_RADIUS_MM = 12;
const EXCLUDE_RADIUS_MM = 6;
const DELAY_MS = 100;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function paintMask(prompt, info, includeMm, excludeMm) {
  const [nx, ny] = info.shape;
  const [sx, sy] = info.spacing;
  const mask = new Uint8Array(nx * ny);

  const paint = (cx, cy, radiusMm, value) => {
    if (radiusMm <= 0) return;
    const rx = Math.ceil(radiusMm / sx);
    const ry = Math.ceil(radiusMm / sy);
    for (let y = Math.max(0, cy - ry); y <= Math.min(ny - 1, cy + ry); y++) {
      for (let x = Math.max(0, cx - rx); x <= Math.min(nx - 1, cx + rx); x++) {
        const dx = (x - cx) * sx;
        const dy = (y - cy) * sy;
        if (dx * dx + dy * dy <= radiusMm * radiusMm) mask[x + y * nx] = value;
      }
    }
  };

  prompt.points.forEach(([x, y], i) => {
    if (prompt.labels[i] === 1) paint(x, y, includeMm, 1);
  });
  prompt.points.forEach(([x, y], i) => {
    if (prompt.labels[i] === 0) paint(x, y, excludeMm, 0);
  });
  return mask;
}

export async function fakeSegmentSlice(prompt, info) {
  await delay(DELAY_MS);
  const [nx, ny] = info.shape;
  const mask = paintMask(prompt, info, INCLUDE_RADIUS_MM, EXCLUDE_RADIUS_MM);
  return { slice: prompt.slice, width: nx, height: ny, score: 0.9, mask };
}

// Like the streaming route (docs/api-proposal.md): the start slice, then upwards, then
// downwards, one slice at a time with progress; a direction ends where the ball ends.
// Abort the signal to cancel; the slices sent so far stay.
const SLICE_MS = 60;

export async function fakePropagate(prompt, info, maxSteps, { signal, onSlice, onProgress } = {}) {
  const t0 = performance.now();
  const nz = info.shape[2];
  const [sx, sy, sz] = info.spacing;
  const total = 2 * maxSteps + 1;
  const zs = [];
  let voxels = 0;
  onProgress?.(0, total);

  const step = async (d) => {
    if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");
    await delay(SLICE_MS);
    if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");
    const z = prompt.slice + d;
    if (z < 0 || z >= nz) return false;
    const distMm = Math.abs(d) * sz;
    const shrink = Math.sqrt(Math.max(0, 1 - (distMm / INCLUDE_RADIUS_MM) ** 2));
    const mask = paintMask(prompt, info, INCLUDE_RADIUS_MM * shrink, EXCLUDE_RADIUS_MM * shrink);
    let count = 0;
    for (const v of mask) count += v;
    if (!count) return false; // stopping rule: the mask has ended
    zs.push(z);
    voxels += count;
    onSlice?.(z, mask);
    onProgress?.(zs.length, total);
    return true;
  };

  await step(0);
  for (let d = 1; d <= maxSteps && (await step(d)); d++);
  for (let d = -1; d >= -maxSteps && (await step(d)); d--);

  return {
    sliceRange: zs.length ? [Math.min(...zs), Math.max(...zs)] : [prompt.slice, prompt.slice],
    sliceCount: zs.length,
    volumeMl: Math.round(voxels * sx * sy * sz) / 1000,
    elapsedMs: Math.round(performance.now() - t0),
    mesh: null,
  };
}
