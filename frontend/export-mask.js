// Export button (M7): saves the mask as a NIfTI file that opens on top of the scan
// in 3D Slicer and ITK-SNAP.
//
// Two ways, chosen automatically:
// 1. Server (preferred, when the server has POST /volumes/{f}/export, docs/api-proposal.md):
//    the browser sends the mask as it holds it (nx * ny * nz bytes, uint8 labels, x fastest,
//    in the RAS grid of /data); the server writes it in the scan's ORIGINAL voxel order
//    and affine.
// 2. Browser (when that route is missing): the browser writes the file itself. A NIfTI-1
//    file is a 348-byte header, 4 empty bytes and the voxels, gzipped. The voxels stay in
//    our RAS grid and the header gets the matching affine from /info (the scan's affine
//    after nibabel's as_closest_canonical). Viewers place images by their affine, so the
//    mask lines up with the original scan in world coordinates. Only a script that
//    compares raw arrays without the affine would also need the original voxel order.

import { serverRoutes, volumeUrl } from "./segmentation.js";

// Export always works: through the server route if it exists, otherwise in the browser.
export function canExport() {
  return true;
}

export function exportSource() {
  return serverRoutes().exportMask ? "server" : "browser";
}

export function exportFileName(filename, gzip = true) {
  return `${filename.replace(/\.nii(\.gz)?$/, "")}_mask.nii${gzip ? ".gz" : ""}`;
}

export async function exportMask(filename, labels, info) {
  const source = exportSource();
  const { blob, gzip } = source === "server"
    ? { blob: await exportOnServer(filename, labels), gzip: true }
    : await exportInBrowser(labels, info);
  const name = exportFileName(filename, gzip);
  download(blob, name);
  return { name, bytes: blob.size, source };
}

async function exportOnServer(filename, labels) {
  let res;
  try {
    res = await fetch(volumeUrl(filename, "export"), {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: labels,
    });
  } catch {
    throw new Error("no answer from the server, see the backend terminal");
  }
  if (!res.ok) {
    let detail = "";
    try {
      detail = (await res.json()).detail ?? "";
    } catch {
      // no JSON body
    }
    throw new Error(detail ? `HTTP ${res.status}: ${detail}` : `HTTP ${res.status}`);
  }
  return res.blob();
}

async function exportInBrowser(labels, info) {
  const header = niftiHeader(info);
  const raw = new Blob([header, labels]);
  if (typeof CompressionStream === "undefined") {
    // Very old browser: save it uncompressed (.nii), which every viewer reads too
    return { blob: raw, gzip: false };
  }
  const gz = raw.stream().pipeThrough(new CompressionStream("gzip"));
  return { blob: await new Response(gz).blob(), gzip: true };
}

function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

// --- NIfTI-1 header (348 bytes, little-endian) plus the 4-byte empty extension field ---
// Field offsets from the NIfTI-1 standard (nifti1.h). Data type uint8, one label per voxel.
export function niftiHeader(info) {
  const [nx, ny, nz] = info.shape;
  // 4x4, rows; maps voxel (i, j, k, 1) to RAS millimetres. Without one (an old /info),
  // fall back to the voxel sizes on the diagonal.
  const [sx, sy, sz] = info.spacing ?? [1, 1, 1];
  const affine = info.affine ?? [[sx, 0, 0, 0], [0, sy, 0, 0], [0, 0, sz, 0], [0, 0, 0, 1]];
  const buf = new ArrayBuffer(352);
  const v = new DataView(buf);
  const bytes = new Uint8Array(buf);
  const LE = true;

  v.setInt32(0, 348, LE); // sizeof_hdr
  bytes[38] = "r".charCodeAt(0); // regular
  const dims = [3, nx, ny, nz, 1, 1, 1, 1];
  dims.forEach((d, i) => v.setInt16(40 + 2 * i, d, LE)); // dim[8]
  v.setInt16(70, 2, LE); // datatype: DT_UINT8
  v.setInt16(72, 8, LE); // bitpix

  const q = quaternFromAffine(affine);
  const pixdim = [q.qfac, q.dx, q.dy, q.dz, 0, 0, 0, 0];
  pixdim.forEach((p, i) => v.setFloat32(76 + 4 * i, p, LE)); // pixdim[8]
  v.setFloat32(108, 352, LE); // vox_offset: data right after header + extension field
  v.setFloat32(112, 1, LE); // scl_slope
  v.setFloat32(116, 0, LE); // scl_inter
  bytes[123] = 2 | 8; // xyzt_units: millimetres, seconds
  v.setFloat32(124, 7, LE); // cal_max: highest label number
  v.setFloat32(128, 0, LE); // cal_min
  writeText(bytes, 148, 80, "MedSAM Slicer mask (written in the browser)"); // descrip

  v.setInt16(252, 1, LE); // qform_code: scanner coordinates
  v.setInt16(254, 1, LE); // sform_code: scanner coordinates
  v.setFloat32(256, q.b, LE);
  v.setFloat32(260, q.c, LE);
  v.setFloat32(264, q.d, LE);
  v.setFloat32(268, affine[0][3], LE); // qoffset_x
  v.setFloat32(272, affine[1][3], LE); // qoffset_y
  v.setFloat32(276, affine[2][3], LE); // qoffset_z
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 4; c++) v.setFloat32(280 + 16 * r + 4 * c, affine[r][c], LE); // srow_x/y/z
  }
  writeText(bytes, 344, 4, "n+1"); // magic, single-file NIfTI-1 ("n+1\0")
  // bytes 348-351 stay 0: no header extension
  return buf;
}

function writeText(bytes, offset, length, text) {
  for (let i = 0; i < Math.min(text.length, length - 1); i++) bytes[offset + i] = text.charCodeAt(i);
}

// Rotation of the affine as a quaternion, the way nifti1_io.c does it
// (nifti_mat44_to_quatern): column lengths are the voxel sizes, a negative determinant
// becomes qfac = -1. ITK (and so ITK-SNAP) reads this qform; other tools read the sform.
export function quaternFromAffine(affine) {
  let [r11, r12, r13] = affine[0];
  let [r21, r22, r23] = affine[1];
  let [r31, r32, r33] = affine[2];
  let dx = Math.hypot(r11, r21, r31);
  let dy = Math.hypot(r12, r22, r32);
  let dz = Math.hypot(r13, r23, r33);
  if (dx === 0) [r11, r21, r31, dx] = [1, 0, 0, 1];
  if (dy === 0) [r12, r22, r32, dy] = [0, 1, 0, 1];
  if (dz === 0) [r13, r23, r33, dz] = [0, 0, 1, 1];
  r11 /= dx; r21 /= dx; r31 /= dx;
  r12 /= dy; r22 /= dy; r32 /= dy;
  r13 /= dz; r23 /= dz; r33 /= dz;

  const det = r11 * r22 * r33 - r11 * r32 * r23 - r21 * r12 * r33 + r21 * r32 * r13 + r31 * r12 * r23 - r31 * r22 * r13;
  let qfac = 1;
  if (det < 0) {
    qfac = -1;
    r13 = -r13; r23 = -r23; r33 = -r33;
  }

  let a = r11 + r22 + r33 + 1;
  let b;
  let c;
  let d;
  if (a > 0.5) {
    a = 0.5 * Math.sqrt(a);
    b = (0.25 * (r32 - r23)) / a;
    c = (0.25 * (r13 - r31)) / a;
    d = (0.25 * (r21 - r12)) / a;
  } else {
    const xd = 1 + r11 - (r22 + r33);
    const yd = 1 + r22 - (r11 + r33);
    const zd = 1 + r33 - (r11 + r22);
    if (xd > 1) {
      b = 0.5 * Math.sqrt(xd);
      c = (0.25 * (r12 + r21)) / b;
      d = (0.25 * (r13 + r31)) / b;
      a = (0.25 * (r32 - r23)) / b;
    } else if (yd > 1) {
      c = 0.5 * Math.sqrt(yd);
      b = (0.25 * (r12 + r21)) / c;
      d = (0.25 * (r23 + r32)) / c;
      a = (0.25 * (r13 - r31)) / c;
    } else {
      d = 0.5 * Math.sqrt(zd);
      b = (0.25 * (r13 + r31)) / d;
      c = (0.25 * (r23 + r32)) / d;
      a = (0.25 * (r21 - r12)) / d;
    }
    if (a < 0) {
      b = -b; c = -c; d = -d;
    }
  }
  return { b, c, d, qfac, dx, dy, dz };
}
