# Measurements: acceptance tests M1–M7

Measured on 9 Dec 2026 (M3, M4 and M6 on 6 Dec) for the midterm on 15 Dec. The tests are the
ones in the scoping document, section 2.

**Machine:** Asen's laptop, NVIDIA RTX 4070 (laptop), Windows 11 without WSL2, Chrome.
SAM2.1 Hiera-Tiny on CUDA (PyTorch 2.15.0+cu132, started with `UV_NO_SYNC=1`).

**Data:** five BraTS 2021 training cases (FLAIR: 00000, 00002, 00003, 00005, 00006, each
240 × 240 × 155 at 1 mm), CT_Abdo (255 × 178 × 256, 1.49 mm), CT_Philips (185 × 232 × 256,
0.96 mm) and ernie_T1 (208 × 256 × 256, 1 mm). The scans are not in the repo
(`Volumes_dataset_export/` is ignored by git).

**How:** with the console helpers in `frontend/app.js` (F12 → Console): `medsam.measureLoad()`,
`medsam.benchmarkScroll()`, `medsam.probeGrey()`, `medsam.measureClicks(50)`; propagation times
from the Mask panel; ITK-SNAP and 3D Slicer 5.12.4 for the viewer comparisons.

## Summary

| Must | Acceptance test | Result | |
|---|---|---|---|
| M1 | 5 BraTS and 2 CT volumes load in under 5 s; L/R, A/P, S/I labels match ITK-SNAP | 199–299 ms (BraTS), 377 ms and 427 ms (CT); letters match ITK-SNAP on ernie_T1 and on a CT | ✓ |
| M2 | Clicking in one view moves the other two; a 240 × 240 × 155 volume scrolls at 30 fps or more; a CT with thick slices looks as in ITK-SNAP | Linked crosshair; 131 / 133 / 142 fps (axial / coronal / sagittal); thick-slice CT has the same proportions as in ITK-SNAP | ✓ |
| M3 | Displayed grey of a probed voxel matches the window/level formula | 20 voxels: difference 0 of 255 | ✓ |
| M4 | Median click-to-overlay under 300 ms (target 150 ms) over 50 clicks | Median 100 ms, 95th percentile 115 ms | ✓ |
| M5 | 155-slice BraTS propagates in under 15 s; result in all three views | 11.4 s first run, 4.6 s after (146 slices in 10.0 s with streaming); mask in all three views and in 3D; the bar counts slices and Cancel stops SAM2 | ✓ |
| M6 | Opacity change applies to all views within one frame | One renderer redraws all three views in the same frame | ✓ |
| M7 | Exported mask opens aligned with the scan in 3D Slicer and ITK-SNAP | `ernie_T1_mask.nii.gz` (written in the browser) sits on the clicked eye in both | ✓ |

## M1: loading

First load of each scan after a server start (the server keeps the last 4 scans in memory, so
only the first run counts). BraTS 00000 loads when the page opens; its time is the
`Loaded …` line printed then. The others from `medsam.measureLoad()`.

| Scan | Shape | Load time |
|---|---|---|
| BraTS2021_00000_flair | 240 × 240 × 155 | 199 ms |
| BraTS2021_00002_flair | 240 × 240 × 155 | 276 ms |
| BraTS2021_00003_flair | 240 × 240 × 155 | 284 ms |
| BraTS2021_00005_flair | 240 × 240 × 155 | 264 ms |
| BraTS2021_00006_flair | 240 × 240 × 155 | 269 ms |
| CT_Abdo | 255 × 178 × 256 | 377 ms |
| CT_Philips | 185 × 232 × 256 | 427 ms |
| ernie_T1 | 208 × 256 × 256 | 559 ms |

An earlier run the same evening (without CT_Philips) gave 214 ms for BraTS 00000, 264–299 ms for
the other BraTS cases, 416 ms for CT_Abdo and 642 ms for ernie_T1.

Orientation: ITK-SNAP and our views show the same picture with the same letters (radiological
layout: the patient's right on the screen's left in axial and coronal, the face on the left in
sagittal). Checked on ernie_T1 (29 Nov) and on CT_Abdo_thick (9 Dec), where the cursor even sits on
the same voxel (ITK-SNAP 128, 90, 44 counts from 1; ours 127, 89, 43 counts from 0).

## M2: three linked views, frame rate, true spacing

`medsam.benchmarkScroll()` steps through every slice of one plane, one per frame, and redraws all
three views each time, on BraTS2021_00000:

| Plane | Slices | fps | Mean draw | Max draw |
|---|---|---|---|---|
| Axial | 155 | 131 | 0.25 ms | 0.6 ms |
| Coronal | 240 | 133 | 0.22 ms | 0.6 ms |
| Sagittal | 240 | 142 | 0.23 ms | 0.6 ms |

The draw takes under 1 ms, so the frame rate is set by the screen and Chrome, not by the viewer.
On battery Chrome may cap it lower (Michaela's laptop showed 23–29 fps with the same draw times).

Thick slices: neither CT has thick slices (CT_Abdo 1.49 mm and CT_Philips 0.96 mm in all three
directions), so CT_Abdo_thick was made from CT_Abdo by keeping every third slice:
255 × 178 × 86 at 1.49 × 1.49 × 4.48 mm. Our coronal view is 380 × 385 mm (almost square) and
the sagittal view 265 × 385 mm (taller than wide), the same proportions as in ITK-SNAP, with the
same staircase at the edges. Made with:

```
uv run --project backend python -c "import nibabel as nib, numpy as np; im=nib.load('Volumes_dataset_export/CT_Abdo.nii.gz'); d=np.round(im.get_fdata()[:,:,::3]).astype(np.int16); a=im.affine.copy(); a[:3,2]*=3; out=nib.Nifti1Image(d,a); out.set_qform(a,1); out.set_sform(a,1); nib.save(out,'Volumes_dataset_export/CT_Abdo_thick.nii.gz')"
```

## M3, M4, M6 (6 Dec)

- **M3:** `medsam.probeGrey()` draws axial slice z = 133 of ernie_T1 one pixel per voxel, reads
  20 pixels back from the GPU and compares them with
  `grey = clamp((value − (level − window/2)) / window, 0, 1) · 255`: largest difference 0 of 255.
- **M4:** `medsam.measureClicks(50)`: median 100 ms, 95th percentile 115 ms from click to drawn
  overlay; the server's part is about 11 ms; all 50 on a slice already encoded (cached). The first
  click on a new slice takes about 460 ms, because SAM2 encodes the slice first.
- **M6:** one WebGL renderer draws all three views, so an opacity change reaches all of them in the
  same frame.

## M5: propagation

On BraTS2021_00000, "Propagate after each click" off so the correction clicks do not start runs,
then Propagate:

| Run | Start | Clicks | Result | Time |
|---|---|---|---|---|
| 1 | z 77 | 1 include, 5 exclude (predicted IoU 0.18) | z 27–92, 66 slices, 82.7 mL | 11.4 s (4 s of it saving and loading the 155 slices once) |
| 2 | z 77 | same | same | 4.6 s |
| 3 | z 78 | 1 include, 5 exclude (predicted IoU 0.18) | z 46–149, 104 slices, 248.1 mL | 6.9 s |

SAM2 does about 15 slices per second on the RTX 4070. The result shows in all three views and as a
surface in the 3D view. On ernie_T1 (one include click in an eye, predicted IoU 0.91): 31 slices,
7.4 mL in 13.0 s on the first run after a server start.

Requirement text and where we stand:

- Starts automatically after each prompt: yes, 0.8 s after the last click (on by default). Since
  12 Dec there is no Propagate button any more (no batch button); see decisions.md.
- Both directions from the prompted slice: yes.
- Progress bar and Cancel: yes, since 12 Dec with `POST /propagate/stream` (docs/api-proposal.md).
  Checked on the RTX 4070 the same day: the line counts "Propagating: n of up to 201 slices" and the
  slices appear one by one; Cancel after 52 slices stopped SAM2 on the server at frame 51 of 78 (the
  backend log stops there); a newer click stops the busy run and the new one runs normally. The
  runs in the table above used the older `/propagate` (no slice count, Cancel only in the browser).
- With streaming, a one-click BraTS 00000 run that took the whole brain (146 slices, 1419 mL) ran in
  10.0 s; Ernie's eye gave 30 slices, 8.1 mL in 12.8 s on the first run after a server start, about
  8 s of it loading the 256 slices once (the count shows 0 meanwhile).

**Finding: the mask drifts.** The only stopping rule is "mask under 10 pixels". In run 1 the mask
stopped by itself upwards but went down past the tumour onto tissue at the base of the brain; in
run 3 it went up over most of the left hemisphere (248 mL). One slice difference in the start gave
a very different result. Planned: also stop when a slice's mask overlaps the previous slice's mask
too little or grows suddenly, and measure it with the Dice script on the five BraTS cases.

## M7: export

The browser writes the mask as NIfTI (uint8, our RAS voxel order, the RAS affine from `/info`,
qform and sform set). `ernie_T1_mask.nii.gz`, exported from an include click in the right eye, sits
on the right eye in ITK-SNAP (6 Dec) and, loaded as a segmentation, in 3D Slicer 5.12.4 (9 Dec), in
the axial and coronal views.

## Other laptop: 4 GB GPU (Michaela, 8 Dec)

Quadro T2000 (4 GB), WSL2, PyTorch 2.13.0+cu129. A click works as on the RTX 4070 (Ernie eye:
366 voxels, predicted IoU 0.91, 951 ms on the first click). Propagation fills the card
(3892 of 4096 MiB): about 22 s per slice on ernie_T1 (256 slices) and about 5 s per slice on BraTS
(155 slices), because SAM2's video predictor keeps all slices on the GPU at 1024 × 1024. SAM2's
`init_state(..., offload_video_to_cpu=True)` keeps them in normal memory instead; not in the repo.
On BraTS 00000, 1 include and 3 exclude clicks gave predicted IoU 0.60.

## Open before the freeze (12 Dec)

- Stopping rule against drift (Michaela), checked with Dice.
