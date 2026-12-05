# MedSAM Slicer

Interactive 3D medical image viewer and prompt-driven segmentation tool built for the Visual Computing course project.

---

## Project Constraints & Conventions

1. **English-Only Codebase & UI**
   - All backend code, frontend code, comments, docstrings, API schemas, and user-facing UI text **must be written in English**.
2. **Python Backend & `uv` Package Management**
   - The backend is written in **Python** (FastAPI + `nibabel` + `numpy` + `scikit-image` + `pillow`).
   - All Python dependencies, virtual environments, and script executions **must be managed with `uv`** via `backend/pyproject.toml` and `backend/.python-version` (Python 3.12).
   - Do not use `pip` directly to modify the environment; use `uv add <package>` / `uv sync`.

---

## Project Structure

```text
VC_visual_computing/
├── README.md
├── MedSAM_Slicer_Project-2 (2).pdf
├── Volumes_dataset_export/          # Sample .nii.gz datasets
├── backend/
│   ├── .python-version              # Pinned Python 3.12 for uv
│   ├── pyproject.toml               # uv dependency manifest
│   ├── uv.lock                      # Locked dependency tree
│   ├── app/
│   │   ├── main.py                  # Pure FastAPI backend server
│   │   └── volume.py                # NIfTI I/O, 3-plane slicing, W/L, Marching Cubes
│   └── scripts/
│       └── inspect_nifti.py         # CLI script to inspect dataset headers & preview
├── docs/
│   ├── decisions.md                 # Decision and scope log (date, decision, why)
│   └── api-proposal.md              # Proposed routes: propagation with progress/Cancel, NIfTI export
└── frontend/                        # Standalone HTML5 Canvas + WebGL2 + Three.js web app
    ├── index.html
    ├── style.css
    ├── app.js                       # App state, UI events, 3D surface view
    ├── config.js                    # Server address, display orientation, W/L presets
    ├── volume-data.js               # Loads the whole volume (/data or dev file)
    ├── volume-renderer.js           # Shared WebGL2 renderer: volume + mask textures, shader
    ├── slice-view.js                # One slice view: size, crosshair, points, letters, clicks
    ├── segmentation.js              # Talks to /segment and /propagate(/stream); decodes the masks
    ├── fake-segmenter.js            # Stand-in masks when the server has no /segment route
    ├── export-mask.js               # Export button: mask to the server, .nii.gz back
    ├── vendor/three/                # Three.js 0.170.0 (MIT), served locally so the demo works offline
    └── tools/
        └── make_dev_volume.py       # Writes frontend/dev/<name>.bin test volumes
```

---

## Setup & Running Locally

### 1. Install backend dependencies with `uv`

If `uv` is installed at `~/.local/bin/uv` (default on macOS):

```bash
cd backend
~/.local/bin/uv sync
```

*(If `uv` is already in your `PATH`, you can simply run `uv sync`.)*

### 1b. Download the SAM 2.1 checkpoint (first time only)

```bash
uv run --project backend python backend/scripts/download_checkpoints.py
```

Saves `sam2.1_hiera_tiny.pt` in `backend/checkpoints/` (ignored by Git). Without it the viewer works,
but `/segment` and `/propagate` fail.

### 2. Start both backend & frontend with one command

```bash
python3 start.py
```

*(On Windows, if `python3` is not found: `uv run --project backend python start.py`)*

- **Interactive 3-Plane + 3D Viewer**: http://127.0.0.1:3000
- **Swagger API Documentation**: http://127.0.0.1:8000/docs

<details>
<summary>Or start backend and frontend manually in separate terminals</summary>

Terminal 1 (Backend):
```bash
cd backend
~/.local/bin/uv run fastapi dev app/main.py
```

Terminal 2 (Frontend):
```bash
python3 -m http.server 3000 --directory frontend
```

On Windows, if `python3` is not found: `uv run --project backend python -m http.server 3000 --directory frontend` (from the repo root).

</details>

### 3b. Volume data for the WebGL slice views

The three slice views are drawn in the browser with WebGL from the whole volume, which comes from
`/volumes/{file}/data`. For testing the front end without the backend's data route, a volume can also be
written once as `frontend/dev/<name>.bin` (float32, x fastest; the folder is ignored by Git). From the repo root:

```bash
uv run --project backend python frontend/tools/make_dev_volume.py
```

Without either, a volume is still shown with the PNG slices. The Volume Info panel says which one is used
("Slice views: WebGL (server)", "WebGL (dev file)" or "PNG slices").

### 3c. Browser console checks

Open the developer tools (F12), tab Console:

- `await medsam.benchmarkScroll()` scrolls through all axial slices and prints fps and draw time
  (`await medsam.benchmarkScroll("coronal")` for another view). Target: 30 fps or more (M2).
- `medsam.promptsForSlice()` gives the points of the current axial slice as `{slice, points, labels}`,
  the body of `POST /segment` and `/propagate`.

### 4. Inspect NIfTI datasets via CLI (optional)

```bash
cd backend
~/.local/bin/uv run python scripts/inspect_nifti.py
```

---

## Current Features (Phase 1)

- **NIfTI Loader**: Reads `.nii.gz` volumes with `nibabel` and normalizes orientation to canonical `RAS+`.
- **Linked 3-Plane Viewer**: Coronal, Sagittal, and Axial views rendered on HTML5 Canvas with synchronized crosshairs, click/drag navigation, and mouse-wheel scrolling.
- **Window / Level Controls**: Real-time intensity windowing for MRI and 16-bit CT volumes.
- **3D Surface Reconstruction**: Real-time iso-surface mesh extraction using `skimage.measure.marching_cubes`, rendered with Three.js (`OrbitControls`) and synchronized 3D crosshairs.
- **WebGL Slice Views** (week 2): all three views are drawn by one WebGL2 renderer from the whole volume in GPU memory (3D texture), so scrolling and window/level need no server request. Each view fills its panel at the true millimetre proportions (also for thick slices), shows L/R, A/P, S/I letters at the edges and the linked crosshair; a click in any view moves all three. An fps label shows the drawing speed. Falls back to PNG slices when no volume data is available. `DISPLAY` in `frontend/config.js` mirrors the display if the ITK-SNAP check asks for it.
- **Window / Level** (week 2): sliders, CT presets (brain, soft tissue, bone), Reset to the percentile window, and right-drag on a view in the Navigate tool (left/right = contrast, up/down = brightness).
- **Click Points** (week 1): Navigate / Include / Exclude tools (keys N, I, E, Escape). Include and exclude points on the axial view are stored in voxel coordinates and shown as green / red dots on their own slice; right-click adds the opposite point, Ctrl+Z undoes, Clear removes all points and the mask.
- **Mask Overlay** (week 2): every change of the points on a slice asks the segmenter for that slice's mask, which is drawn in amber in all three views with an opacity slider. The masks come from SAM2 on the server (`/segment`); if the server has no such route, a fake segmenter (a disc around the include points) stands in. `frontend/segmentation.js` is the only file that talks to the segmenter.
- **Propagation** (week 3): the Propagate button (key P) sends the points of the current axial slice to the server; SAM2 carries the mask up to 15 slices up and down. Every returned slice goes into the mask texture, the 3D view shows the mask surface in the same colour over a see-through skin, and the Mask panel shows the slice range, volume in mL and time. A progress bar and Cancel (button or Esc) show and stop the run: with the streaming route of `docs/api-proposal.md` slices appear one by one with real progress; with the current `/propagate` the bar shows the elapsed time.
- **Export** (M7, waiting for the server route): the Export button sends the mask to `POST /volumes/{file}/export` and downloads `<name>_mask.nii.gz` in the scan's original orientation. It stays disabled until the server has the route.

---

## Key API Endpoints

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/health` | Health check |
| `GET` | `/volumes` | List available `.nii.gz` files |
| `GET` | `/volumes/{filename}/info` | Volume shape, voxel spacing, intensity range, default W/L |
| `GET` | `/volumes/{filename}/slice` | Render a 2D slice PNG (`plane`, `index`, `window`, `level`) |
| `GET` | `/volumes/{filename}/mesh` | Extract 3D Marching Cubes surface mesh (`threshold`, `step_size`) |
| `GET` | `/volumes/{filename}/data` | Whole volume as raw bytes (x fastest; `dtype` from `/info`) for the WebGL views |
| `POST` | `/volumes/{filename}/segment` | SAM2 mask for one axial slice from `{slice, points, labels}` |
| `POST` | `/volumes/{filename}/propagate` | SAM2 propagation from one slice (`max_steps` each way), mask per slice + 3D mask mesh |
| `POST` | `/volumes/{filename}/propagate/stream` | Proposed (`docs/api-proposal.md`): the same, one JSON line per slice, Cancel by closing the request |
| `POST` | `/volumes/{filename}/export` | Proposed (`docs/api-proposal.md`): mask bytes in, `.nii.gz` in the original orientation out |
# MedSAM_slicer
