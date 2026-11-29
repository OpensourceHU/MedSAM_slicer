// Front-end settings in one place.

// API_BASE: where the FastAPI backend runs. Change this one line if it runs elsewhere.
export const API_BASE = "http://127.0.0.1:8000";

// How the slice views are oriented on screen (WebGL views). Check against ITK-SNAP
// on the same file (M1 test) and change these if its letters differ from ours.
// mirrorLeftRight      false: patient's right on the screen's right in axial and coronal
//                             (same as the backend's PNG slices); true: patient's right on
//                             the screen's left (radiological convention)
// sagittalAnteriorLeft false: nose to the right in the sagittal view; true: nose to the left
export const DISPLAY = {
  mirrorLeftRight: false,
  sagittalAnteriorLeft: false,
};

// Window/level presets for CT (Hounsfield units). MRI uses "Reset" (auto from percentiles).
export const WL_PRESETS = {
  brain: { label: "CT brain", window: 80, level: 40 },
  soft: { label: "CT soft tissue", window: 400, level: 40 },
  bone: { label: "CT bone", window: 1800, level: 400 },
};
