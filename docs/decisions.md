# Decision and scope log

One line per decision: date, what was decided, and why. Newest at the bottom.
This log feeds the methods and reflection sections of the final report.

| Date | Decision | Why |
| --- | --- | --- |
| 17 Nov | The app runs as a local web app: the FastAPI server runs on the user's machine and serves the page and the API | The model needs the GPU in our laptops; no hosting cost; graders start it from the README (M12) |
| 17 Nov | Clicks first (M4), brush strokes later as a Should (S4) | Agreed with the lecturer: once clicks work, strokes and boxes are an easy extension |
| 17 Nov | No DICOM loading | Agreed with the lecturer: not needed; DICOM can be converted to NIfTI with dcm2niix |
| 17 Nov | SAM2 installed from Meta's GitHub, not the PyPI "sam2" package | The PyPI package is a third-party upload, not Meta's; we run what we cite |
| 17 Nov | Every volume is reoriented to RAS on load (nibabel as_closest_canonical); export maps masks back to the original affine | Viewer and model always see the same axis directions; one reverse step at export (M7) |
| 22 Nov | The volume is sent to the browser as int16 when the values fit, otherwise float32; /info says which ("dtype") | The Ernie T1 has values up to 65535 with decimals, which int16 cannot hold. Changes the "16-bit integers" line in the scoping document |
| 22 Nov | Until /data exists, the front end loads frontend/dev/<name>.bin written by frontend/tools/make_dev_volume.py | The WebGL view can be built without waiting for the backend; switching to /data needs no front-end change |
| 22 Nov | The axial view keeps the orientation of the backend's PNG slices (x to the right, anterior at the top) | Same picture as before; checking left/right against ITK-SNAP is planned for week 2 (M1) |
| 22 Nov | One shared WebGL2 renderer draws all three slice views; each view copies its picture into its own 2D canvas and draws the crosshair, points and letters on top | WebGL contexts cannot share textures, so three contexts would hold the volume three times in GPU memory. Replaces the week 1 two-canvas axial view |
| 22 Nov | Masks are kept in a second 3D texture (one byte per voxel, the label number) and blended in the same shader with an opacity slider | The overlay costs no extra draw, works in all three views at once, and leaves room for more labels (S1) |
| 22 Nov | Until the server route exists, a fake segmenter (12 mm disc around include points, 6 mm hole around exclude points, 100 ms delay) answers the clicks; frontend/segmentation.js is the only file that changes for the real route | Front end and model can be built in parallel. Proposed answer format: {slice, width, height, score, mask} with mask as width x height bytes, x fastest |
| 22 Nov | Orientation letters (L/R, A/P, S/I) are drawn on every view; DISPLAY in frontend/config.js mirrors left/right (and anterior/posterior in the sagittal view) without touching the data | The ITK-SNAP check (M1) can change the display with one setting. Default: same as the backend PNG slices |
| 22 Nov | Window/level presets for CT (brain 80/40, soft tissue 400/40, bone 1800/400); Reset goes back to the 1st-99th percentile window from /info, which is the MRI default | Standard CT values; MRI has no fixed units, so a percentile window is the only general default |
| 22 Nov | Right-drag on a view changes window (left/right) and level (up/down); right-click still adds the opposite point on the axial view in the Include/Exclude tools | Same gesture as ITK-SNAP and 3D Slicer; no clash because W/L drag only works in the Navigate tool |
| 22 Nov | Slice views redraw once per animation frame and show fps and draw time; medsam.benchmarkScroll() in the console scrolls through all slices and reports fps | Gives the number for the speed target (M2) on our own laptops |
| 29 Nov | Kane's SAM2 routes are plain HTTP requests (POST /segment, POST /propagate) instead of the planned WebSocket; the front end uses them as they are | They work now and match our click format. Propagation has no progress or cancel yet: needed for M5 |
| 29 Nov | Masks from the server (RGBA PNG in the backend's slice orientation) are decoded in the browser into the mask texture, one byte per voxel; Kane's 2D image overlay is replaced by it | One mask store for all three views and the opacity slider (M6); no change to Kane's routes needed |
| 29 Nov | Propagated slices go into the same mask texture; the 3D mask surface from /propagate uses the mask's label colour over a see-through skin | 2D and 3D show the same mask in the same colour |
| 29 Nov | The front end asks /openapi.json at start whether /segment exists; if not, the fake segmenter answers | The viewer keeps working with a backend without SAM2 |
| 29 Nov | The slice views use the radiological layout, like ITK-SNAP: patient's right on the screen's left (axial, coronal) and the face to the left (sagittal); DISPLAY in frontend/config.js | M1 check against ITK-SNAP on ernie_T1: the same pictures and letters. The data stays in RAS; only the display is mirrored |
| 29 Nov | Asen builds the propagation progress bar and Cancel (M5) and the Export button (M7) | The plan gave these front-end pieces to nobody |
| 29 Nov | Propagation shows a progress bar and has Cancel (button and Esc). With the proposed streaming route (docs/api-proposal.md) each slice is drawn as it arrives and Cancel stops SAM2 on the server; with the current /propagate the bar only shows the elapsed time and Cancel stops waiting in the browser | M5 needs progress and cancel. The front end works now and gets real progress as soon as the route exists |
| 29 Nov | Proposed to Kane: POST /propagate/stream (one JSON line per slice, Cancel by closing the request) and POST /export (mask bytes in, .nii.gz in the original orientation out), each with a server sketch tested against a stand-in segmenter | Simpler than a WebSocket; front end and server build to one format. A plain generator did not stop SAM2 on Cancel in the test, so the sketch checks request.is_disconnected() |
| 29 Nov | The Export button sends the mask as the browser holds it (uint8, x fastest, RAS grid of /data); the server maps it back to the scan's original orientation and affine | The mask lives in the browser; one reorientation step on the server (M7) |
| 29 Nov | Three.js 0.170.0 is served from frontend/vendor/ instead of unpkg.com | The demo works without internet |
| 29 Nov | The 3D mask surface is drawn after the see-through skin (renderOrder 2) with a slight glow | Behind the many skin layers it was hard to see |
