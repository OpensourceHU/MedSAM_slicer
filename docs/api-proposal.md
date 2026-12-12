# Proposal: progress, Cancel and export routes (29 Nov)

**Status 12 Dec:** section 1 is built in the backend (`propagate_iter` in `backend/app/segmenter.py`,
the route in `backend/app/main.py`, as sketched below plus a lock so two streamed runs never share
SAM2's video state). Section 2 (`/export`) is still a proposal; the browser writes the export.

From Asen (front end) to Kane (server). Two new routes; the existing routes stay as they are.
The front end is already built to this format and tested against a stand-in server; it finds the
routes in `/openapi.json` and uses them as soon as they exist. Until then it falls back to the current
`/propagate` (no progress, Cancel only stops waiting in the browser), and since 5 Dec the Export
button writes the NIfTI in the browser (RAS voxel order with the matching affine; your route would
restore the scan's original voxel order and is used as soon as it exists).

## 1. Propagation with progress and Cancel (M5)

`POST /volumes/{filename}/propagate/stream?max_steps=15`

- Body: the same as `/propagate`: `{"slice": z, "points": [[x, y], ...], "labels": [1, 0, ...]}` (voxel coordinates).
- Response: `application/x-ndjson`, one JSON object per line, each sent as soon as it is ready:

```
{"type": "start", "start_slice": 128, "total": 31}
{"type": "slice", "z": 128, "done": 1, "total": 31, "mask_png_base64": "..."}
{"type": "slice", "z": 129, "done": 2, "total": 31, "mask_png_base64": "..."}
...
{"type": "done", "slice_range": [118, 143], "slice_count": 26, "voxel_count": 7345,
 "volume_ml": 7.345, "elapsed_ms": 71100, "mask_mesh": {...}}
```

- `total` = 2 × max_steps + 1, an upper bound: when the stopping rule ends a direction early, `done` simply comes sooner.
- `mask_png_base64` and the `done` fields: exactly as in `/segment` and `/propagate` now.
- On an error: `{"type": "error", "detail": "..."}` and the end of the response.
- **Cancel = the browser closes the request.** No extra route: the server stops at the next slice.

Sketch for `main.py`, tested against a stand-in segmenter: SAM2 runs in one thread for the whole run (torch
inference and autocast modes are per thread), the response reads from a queue, and it checks
`request.is_disconnected()` between events. A plain (sync) generator with `finally: stop.set()` is **not** enough:
in our test the server kept computing after the browser had closed the request.

```python
import asyncio, json, queue, threading
from fastapi import Request
from fastapi.responses import StreamingResponse

@app.post("/volumes/{filename}/propagate/stream")
def propagate_stream(filename: str, req: SegmentRequest, request: Request,
                     max_steps: int = Query(15, ge=1, le=100)):
    vol, info = load_volume_array(filename)          # + the same checks as /propagate
    nx, ny, nz = info.shape
    rot_points = [[p[0], ny - 1 - p[1]] for p in req.points]
    total = 2 * max_steps + 1
    events, stop = queue.Queue(), threading.Event()

    def work():
        try:
            t0 = time.perf_counter()
            masks = {}
            for z, mask_2d in get_segmenter().propagate_iter(filename, vol, req.slice, rot_points, req.labels, max_steps):
                if stop.is_set():
                    return                           # the browser pressed Cancel
                masks[z] = mask_2d
                events.put({"type": "slice", "z": int(z), "done": len(masks), "total": total,
                            "mask_png_base64": _mask_to_png_base64(mask_2d)})
            events.put({"type": "done", **propagation_summary(masks, info, t0)})  # the fields /propagate returns now
        except Exception as exc:
            events.put({"type": "error", "detail": str(exc)})
        finally:
            events.put(None)

    async def lines():
        threading.Thread(target=work, daemon=True).start()
        try:
            yield json.dumps({"type": "start", "start_slice": req.slice, "total": total}) + "\n"
            while not await request.is_disconnected():   # the browser pressed Cancel
                try:
                    event = await asyncio.to_thread(events.get, True, 0.25)
                except queue.Empty:
                    continue
                if event is None:
                    break
                yield json.dumps(event) + "\n"
        finally:
            stop.set()                               # SAM2 stops at its next slice

    return StreamingResponse(lines(), media_type="application/x-ndjson")
```

`propagate_iter` in `segmenter.py` is the loop of `propagate` with `yield (z, mask)` instead of filling the dict
(start slice first, then upwards, then downwards). `propagation_summary` is the part of `/propagate` that builds
`mask_3d`, `voxel_count`, `volume_ml`, `slice_range` and `mask_mesh`.

## 2. NIfTI export (M7)

`POST /volumes/{filename}/export`

- Body: `application/octet-stream`, the mask as the browser holds it: `nx × ny × nz` bytes, uint8 label values
  (0 = background), x fastest, in the same RAS grid as `/data` (shape from `/info`).
- Response: `application/gzip`, a `.nii.gz` in the **original** orientation and affine of the scan, so it opens
  aligned in 3D Slicer and ITK-SNAP (M7 test), with
  `Content-Disposition: attachment; filename="<name>_mask.nii.gz"`.

```python
import gzip
import nibabel as nib
from fastapi import Request
from nibabel.orientations import apply_orientation, axcodes2ornt, io_orientation, ornt_transform

@app.post("/volumes/{filename}/export")
async def export_mask(filename: str, request: Request) -> Response:
    vol, info = load_volume_array(filename)
    nx, ny, nz = info.shape
    raw = await request.body()
    if len(raw) != nx * ny * nz:
        raise HTTPException(status_code=400, detail="Mask size does not match the volume")
    mask_ras = np.frombuffer(raw, dtype=np.uint8).reshape((nx, ny, nz), order="F")
    original = nib.load(resolve_volume_path(filename))
    back = ornt_transform(axcodes2ornt(("R", "A", "S")), io_orientation(original.affine))
    mask = np.ascontiguousarray(apply_orientation(mask_ras, back), dtype=np.uint8)
    out = nib.Nifti1Image(mask, original.affine)
    out.set_qform(original.affine, code=1)
    out.set_sform(original.affine, code=1)
    name = filename.removesuffix(".gz").removesuffix(".nii") + "_mask.nii.gz"
    return Response(gzip.compress(out.to_bytes()), media_type="application/gzip",
                    headers={"Content-Disposition": f'attachment; filename="{name}"'})
```

Check: `nib.as_closest_canonical(nib.load(exported)).get_fdata()` equals the mask the browser sent.
