// Export button (M7): sends the mask to the server, which writes it as NIfTI in the scan's
// original orientation and affine (docs/api-proposal.md, section 2), and downloads the file.
//
// The mask is sent exactly as the browser holds it: nx * ny * nz bytes, uint8 label values,
// x fastest, in the RAS grid of /data. The button stays disabled until the server has the route.

import { serverRoutes, volumeUrl } from "./segmentation.js";

export function canExport() {
  return serverRoutes().exportMask;
}

export function exportFileName(filename) {
  return `${filename.replace(/\.nii(\.gz)?$/, "")}_mask.nii.gz`;
}

export async function exportMask(filename, labels) {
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
  const blob = await res.blob();
  const name = exportFileName(filename);
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  return { name, bytes: blob.size };
}
