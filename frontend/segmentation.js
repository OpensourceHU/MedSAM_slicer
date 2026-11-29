// The one place where the front end asks for a mask.
//
// Today: the fake segmenter (a disc around the points), so the whole click -> mask
// path in the browser can be built and tested before the server is ready.
// Week 2, when Kane's WebSocket prompt route exists: replace the body of
// segmentSlice() with "send the prompt, wait for the mask message". Nothing else
// in the front end changes, because the result has the same shape.
//
//   input:  { slice, points: [[x, y], ...], labels: [1, 0, ...] }  (voxel coordinates, axial slice)
//   output: { slice, width, height, score, mask }                  (mask: Uint8Array, x fastest)

import { fakeSegmentSlice } from "./fake-segmenter.js";

export const SEGMENTER_NAME = "fake (until the server route exists)";

export async function segmentSlice(prompt, info) {
  return fakeSegmentSlice(prompt, info);
}
