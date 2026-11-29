// Stand-in for SAM2 until Kane's WebSocket route exists.
//
// Takes the points of one axial slice ({slice, points, labels}, voxel coordinates)
// and after about 100 ms returns a mask in the format we propose for the server:
//   { slice, width, height, score, mask }   mask: Uint8Array(width * height), x fastest,
//                                            1 = inside, 0 = outside
// The fake mask is a disc of 12 mm around every include point, minus a disc of 6 mm
// around every exclude point. Discs are round in millimetres, so voxel spacing counts.

const INCLUDE_RADIUS_MM = 12;
const EXCLUDE_RADIUS_MM = 6;
const DELAY_MS = 100;

export async function fakeSegmentSlice(prompt, info) {
  await new Promise((resolve) => setTimeout(resolve, DELAY_MS));
  const [nx, ny] = info.shape;
  const [sx, sy] = info.spacing;
  const mask = new Uint8Array(nx * ny);

  const paint = (cx, cy, radiusMm, value) => {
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
    if (prompt.labels[i] === 1) paint(x, y, INCLUDE_RADIUS_MM, 1);
  });
  prompt.points.forEach(([x, y], i) => {
    if (prompt.labels[i] === 0) paint(x, y, EXCLUDE_RADIUS_MM, 0);
  });

  return { slice: prompt.slice, width: nx, height: ny, score: 0.9, mask };
}
