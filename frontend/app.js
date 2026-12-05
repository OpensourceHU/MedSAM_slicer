import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { API_BASE, DISPLAY, WL_PRESETS, PROPAGATE_MAX_STEPS } from "./config.js";
import { SliceView } from "./slice-view.js";
import { VolumeRenderer, LABEL_COLORS } from "./volume-renderer.js";
import { loadVolumeData } from "./volume-data.js";
import { segmentSlice, propagateFrom, detectSegmenter, segmenterMode, serverRoutes } from "./segmentation.js";
import { canExport, exportMask } from "./export-mask.js";

const PLANES = ["axial", "coronal", "sagittal"];

const state = {
  filename: null,
  info: null,
  coords: { x: 0, y: 0, z: 0 },
  window: 255,
  level: 127,
  threshold: 60,
  wireframe: false,
  images: { axial: null, coronal: null, sagittal: null },
  useGL: false, // slice views drawn by WebGL from the volume (true) or from PNG slices (false)
  tool: "navigate", // "navigate" | "include" | "exclude"
  prompts: [], // click points: { x, y, z, label } with label 1 = include, 0 = exclude
  maskOpacity: 0.5,
  activeLabel: 1, // one label for now; the label manager (M8) comes in week 5
  lastMask: null, // { slice, detail } of the last mask that arrived
  lastPropagation: null, // { sliceRange, sliceCount, volumeMl, elapsedMs } of the last propagation
  maskMeshData: null, // 3D surface of the propagated mask, from the server
  maskSlices: new Set(), // axial slices that hold mask voxels (for the Export button)
  propagating: false,
};

const els = {
  volumeSelect: document.getElementById("volumeSelect"),
  coordReadout: document.getElementById("coordReadout"),
  metaShape: document.getElementById("metaShape"),
  metaSpacing: document.getElementById("metaSpacing"),
  metaRange: document.getElementById("metaRange"),
  windowSlider: document.getElementById("windowSlider"),
  levelSlider: document.getElementById("levelSlider"),
  windowVal: document.getElementById("windowVal"),
  levelVal: document.getElementById("levelVal"),
  resetWLBtn: document.getElementById("resetWLBtn"),
  axialSlider: document.getElementById("axialSlider"),
  coronalSlider: document.getElementById("coronalSlider"),
  sagittalSlider: document.getElementById("sagittalSlider"),
  axialVal: document.getElementById("axialVal"),
  coronalVal: document.getElementById("coronalVal"),
  sagittalVal: document.getElementById("sagittalVal"),
  axialLabel: document.getElementById("axialLabel"),
  coronalLabel: document.getElementById("coronalLabel"),
  sagittalLabel: document.getElementById("sagittalLabel"),
  thresholdSlider: document.getElementById("thresholdSlider"),
  thresholdVal: document.getElementById("thresholdVal"),
  wireframeToggle: document.getElementById("wireframeToggle"),
  meshStats: document.getElementById("meshStats"),
  meshStatusLabel: document.getElementById("meshStatusLabel"),
  threeContainer: document.getElementById("threeContainer"),
  canvases: {
    axial: document.getElementById("axialCanvas"),
    coronal: document.getElementById("coronalCanvas"),
    sagittal: document.getElementById("sagittalCanvas"),
  },
  metaRender: document.getElementById("metaRender"),
  toolButtons: document.querySelectorAll(".tool-btn"),
  activeToolLabel: document.getElementById("activeToolLabel"),
  promptInfo: document.getElementById("promptInfo"),
  undoPromptBtn: document.getElementById("undoPromptBtn"),
  clearPromptsBtn: document.getElementById("clearPromptsBtn"),
  presetButtons: document.querySelectorAll("[data-preset]"),
  fpsLabel: document.getElementById("fpsLabel"),
  opacitySlider: document.getElementById("opacitySlider"),
  opacityVal: document.getElementById("opacityVal"),
  maskStatus: document.getElementById("maskStatus"),
  maskInfo: document.getElementById("maskInfo"),
  propagateBtn: document.getElementById("propagateBtn"),
  propagateInfo: document.getElementById("propagateInfo"),
  cancelPropagateBtn: document.getElementById("cancelPropagateBtn"),
  propagateProgress: document.getElementById("propagateProgress"),
  propagateBar: document.getElementById("propagateBar"),
  exportBtn: document.getElementById("exportBtn"),
  exportInfo: document.getElementById("exportInfo"),
};

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

// --- WebGL slice views (fall back to Kane's PNG slices without WebGL2 or volume data) ---
// One renderer holds the volume on the GPU once; each view copies its slice from it.
let renderer = null;
const views = {};
try {
  renderer = new VolumeRenderer();
  for (const plane of PLANES) {
    views[plane] = new SliceView(els.canvases[plane], plane, renderer, (p) => requestRender([p]));
  }
} catch (err) {
  console.warn("Slice views fall back to PNG slices:", err);
  renderer = null;
}

// Mirror a view left-right? (display convention, set in config.js)
function flipFor(plane) {
  return plane === "sagittal" ? DISPLAY.sagittalAnteriorLeft : DISPLAY.mirrorLeftRight;
}

function setRenderMode(useGL, source) {
  state.useGL = useGL;
  for (const plane of PLANES) {
    if (useGL) views[plane].setGeometry(state.info.shape, state.info.spacing, flipFor(plane));
    else views[plane]?.deactivate();
  }
  els.metaRender.textContent = useGL ? `WebGL (${source})` : "PNG slices";
}

// --- Drawing: all redraws are collected and done once per animation frame ---
const pendingPlanes = new Set();
let frameRequested = false;
const perf = { burst: [], fps: null, drawMs: 0, lastShown: 0 };

function requestRender(planes = PLANES) {
  if (!state.useGL) return;
  for (const p of planes) pendingPlanes.add(p);
  if (!frameRequested) {
    frameRequested = true;
    requestAnimationFrame(renderFrame);
  }
}

function renderFrame(time) {
  frameRequested = false;
  if (!state.useGL) {
    pendingPlanes.clear();
    return;
  }
  const start = performance.now();
  for (const plane of pendingPlanes) views[plane].render(state);
  pendingPlanes.clear();
  recordFrame(time, performance.now() - start);
}

// fps = frames per second while the views keep redrawing (scrolling, dragging);
// draw = time one redraw takes. Frames more than 250 ms apart start a new burst.
function recordFrame(time, drawMs) {
  const burst = perf.burst;
  if (burst.length && time - burst.at(-1) > 250) burst.length = 0;
  burst.push(time);
  if (burst.length > 60) burst.shift();
  perf.drawMs = drawMs;
  if (burst.length >= 5) perf.fps = ((burst.length - 1) * 1000) / (burst.at(-1) - burst[0]);
  if (time - perf.lastShown > 250) {
    perf.lastShown = time;
    showFps();
  }
}

function showFps() {
  const fps = perf.fps === null ? "-" : Math.round(perf.fps);
  els.fpsLabel.textContent = `fps ${fps} · draw ${perf.drawMs.toFixed(1)} ms`;
  els.fpsLabel.classList.toggle("ok", perf.fps !== null && perf.fps >= 30);
  els.fpsLabel.classList.toggle("slow", perf.fps !== null && perf.fps < 30);
}

// M2 test: step through every slice of one plane, one per animation frame, redrawing
// all three views each time (as when scrolling). In the browser console:
//   await medsam.benchmarkScroll()        or   await medsam.benchmarkScroll("coronal")
function benchmarkScroll(plane = "axial") {
  return new Promise((resolve) => {
    if (!state.useGL) {
      resolve(null);
      return;
    }
    const axis = { axial: ["z", 2], coronal: ["y", 1], sagittal: ["x", 0] }[plane];
    const [key, dim] = axis;
    const n = state.info.shape[dim];
    const startValue = state.coords[key];
    const times = [];
    const draws = [];
    let i = 0;
    const step = (time) => {
      state.coords[key] = i;
      const t0 = performance.now();
      for (const p of PLANES) views[p].render(state);
      draws.push(performance.now() - t0);
      times.push(time);
      i += 1;
      if (i < n) {
        requestAnimationFrame(step);
        return;
      }
      state.coords[key] = startValue;
      syncUI();
      requestRender();
      update3DCrosshair();
      const fps = ((times.length - 1) * 1000) / (times.at(-1) - times[0]);
      const result = {
        plane,
        slices: n,
        fps: Math.round(fps),
        avgDrawMs: Number((draws.reduce((a, b) => a + b, 0) / draws.length).toFixed(2)),
        maxDrawMs: Number(Math.max(...draws).toFixed(2)),
      };
      console.log("Scroll benchmark:", result);
      resolve(result);
    };
    requestAnimationFrame(step);
  });
}

// --- Window / level (sliders, presets, right-drag) ---
let wlTimer = null;
function setWindowLevel(window, level) {
  state.window = clamp(Math.round(window), Number(els.windowSlider.min), Number(els.windowSlider.max));
  state.level = clamp(Math.round(level), Number(els.levelSlider.min), Number(els.levelSlider.max));
  syncUI();
  if (state.useGL) {
    requestRender(); // instant: only shader values change
  } else {
    clearTimeout(wlTimer);
    wlTimer = setTimeout(refreshAllPlanes, 30);
  }
}

// Right-drag in Navigate mode: left/right changes the window (contrast),
// up/down the level (brightness). Sensitivity follows the current window.
let wlDrag = null;
function startWLDrag(event) {
  wlDrag = { x: event.clientX, y: event.clientY, window: state.window, level: state.level };
}
window.addEventListener("mousemove", (e) => {
  if (!wlDrag) return;
  const perPixel = Math.max(wlDrag.window, 1) / 200;
  setWindowLevel(
    wlDrag.window + (e.clientX - wlDrag.x) * perPixel,
    wlDrag.level + (e.clientY - wlDrag.y) * perPixel,
  );
});
window.addEventListener("mouseup", () => {
  wlDrag = null;
});

// --- Click points (prompts) and masks ---
function setTool(tool) {
  state.tool = tool;
  for (const btn of els.toolButtons) btn.classList.toggle("active", btn.dataset.tool === tool);
  els.activeToolLabel.textContent = tool[0].toUpperCase() + tool.slice(1);
  els.canvases.axial.dataset.tool = tool;
}

function isPromptTool() {
  return state.tool === "include" || state.tool === "exclude";
}

function updatePromptInfo() {
  const here = state.prompts.filter((p) => p.z === state.coords.z);
  const inc = here.filter((p) => p.label === 1).length;
  els.promptInfo.textContent = state.prompts.length
    ? `This slice: ${inc} include, ${here.length - inc} exclude · total ${state.prompts.length}`
    : "No points yet";
}

function updateMaskInfo() {
  if (!state.useGL) {
    els.maskInfo.textContent = "Masks need the WebGL views";
    return;
  }
  const n = renderer.labelCount(state.coords.z);
  const last = state.lastMask;
  if (!n) {
    els.maskInfo.textContent = "No mask on this slice";
    return;
  }
  const detail = last && last.slice === state.coords.z ? ` · ${last.detail}` : "";
  els.maskInfo.textContent = `This slice: ${n} voxels${detail}`;
}

// The points of one axial slice in the agreed format for the backend:
// { slice, points: [[x, y], ...], labels: [1, 0, ...] } in voxel coordinates.
function promptsForSlice(z = state.coords.z) {
  const here = state.prompts.filter((p) => p.z === z);
  return { slice: z, points: here.map((p) => [p.x, p.y]), labels: here.map((p) => p.label) };
}

// Ask for a new mask for slice z whenever its points change. Only the newest
// answer per slice is used, so fast clicking never shows an outdated mask.
const latestRequest = new Map(); // slice -> request number
let requestCounter = 0;

async function updateMaskForSlice(z) {
  if (!state.useGL) return;
  const filename = state.filename;
  const prompt = promptsForSlice(z);
  requestCounter += 1;
  const id = requestCounter;
  latestRequest.set(z, id);

  if (!prompt.labels.includes(1)) {
    // No include point left on this slice: no mask there
    renderer.setLabelSlice(z, null, state.activeLabel);
    noteMaskSlice(z);
    updateMaskInfo();
    requestRender();
    return;
  }

  els.maskInfo.textContent = "Segmenting...";
  const t0 = performance.now();
  let result;
  try {
    result = await segmentSlice(prompt, state.info, filename);
  } catch (err) {
    console.warn("Segmentation failed:", err);
    if (state.filename === filename && latestRequest.get(z) === id) {
      els.maskInfo.textContent = `Segmentation failed: ${err.message}`;
    }
    return;
  }
  if (state.filename !== filename || latestRequest.get(z) !== id) return; // outdated answer
  const [nx, ny] = state.info.shape;
  if (result.slice !== z || result.width !== nx || result.height !== ny || result.mask.length !== nx * ny) {
    console.warn("Mask does not fit this slice:", result);
    return;
  }
  renderer.setLabelSlice(z, result.mask, state.activeLabel);
  noteMaskSlice(z);
  const ms = Math.round(performance.now() - t0);
  state.lastMask = { slice: z, detail: segmenterMode() === "server" ? result.detail : `fake mask · ${ms} ms` };
  updateMaskInfo();
  requestRender();
}

function addPrompt(event) {
  const v = views.axial.eventToVoxel(event, state.coords);
  let label = state.tool === "include" ? 1 : 0;
  if (event.button === 2) label = 1 - label; // right-click adds the opposite point
  state.prompts.push({ x: v.x, y: v.y, z: v.z, label });
  updatePromptInfo();
  els.coordReadout.textContent = `Voxel: (${v.x}, ${v.y}, ${v.z}) · ${label ? "include" : "exclude"}`;
  requestRender(["axial"]);
  updateMaskForSlice(v.z);
}

function removeLastPrompt() {
  const p = state.prompts.pop();
  updatePromptInfo();
  if (p) updateMaskForSlice(p.z);
  requestRender(["axial"]);
}

function clearPrompts() {
  state.prompts = [];
  latestRequest.clear();
  state.lastMask = null;
  resetPropagation();
  if (state.useGL) renderer.clearLabels();
  state.maskSlices.clear();
  updateExportState();
  updatePromptInfo();
  updateMaskInfo();
  requestRender();
}

// Which axial slices hold mask voxels; the Export button needs at least one.
function noteMaskSlice(z) {
  if (renderer.labelCount(z) > 0) state.maskSlices.add(z);
  else state.maskSlices.delete(z);
  updateExportState();
}

// --- Propagation: the mask of one axial slice carried to the slices above and below ---
// SAM2 on the server follows the mask from slice to slice. With the streaming route
// (docs/api-proposal.md) every slice is drawn as it arrives and the bar shows real progress;
// with Kane's current /propagate the bar only shows that it is busy and the elapsed time.
// Cancel (button or Esc) stops waiting; slices that already arrived stay.
let propagationCounter = 0;
let propagation = null; // { id, controller, t0, done, total, received, timer } while one runs

function updatePropagateInfo(text) {
  const p = state.lastPropagation;
  els.propagateInfo.textContent =
    text ??
    (p
      ? `z ${p.sliceRange[0]}–${p.sliceRange[1]} (${p.sliceCount} slices) · ${p.volumeMl} mL · ${(p.elapsedMs / 1000).toFixed(1)} s`
      : "Not propagated yet");
}

function showProgress() {
  const run = propagation;
  const busy = Boolean(run);
  els.propagateBtn.disabled = busy;
  els.cancelPropagateBtn.disabled = !busy;
  els.propagateProgress.hidden = !busy;
  if (!busy) return;
  const seconds = ((performance.now() - run.t0) / 1000).toFixed(0);
  if (run.total) {
    els.propagateProgress.classList.remove("indeterminate");
    els.propagateBar.style.width = `${Math.round((100 * run.done) / run.total)}%`;
    updatePropagateInfo(`Propagating: ${run.done} of up to ${run.total} slices · ${seconds} s`);
  } else {
    els.propagateProgress.classList.add("indeterminate");
    els.propagateBar.style.width = "";
    updatePropagateInfo(`Propagating… ${seconds} s (the server sends no progress yet)`);
  }
}

function endPropagation() {
  if (propagation) clearInterval(propagation.timer);
  propagation = null;
  state.propagating = false;
  showProgress();
  updateExportState();
}

function cancelPropagation() {
  propagation?.controller.abort();
}

function resetPropagation() {
  propagationCounter += 1; // an answer still on its way is ignored
  cancelPropagation();
  endPropagation();
  state.lastPropagation = null;
  showMaskMesh(null);
  updatePropagateInfo();
}

async function runPropagation(z = state.coords.z) {
  if (propagation) return;
  if (!state.useGL || !state.filename) {
    updatePropagateInfo("Propagation needs the WebGL views");
    return;
  }
  const prompt = promptsForSlice(z);
  if (!prompt.labels.includes(1)) {
    updatePropagateInfo(`Add an include point on slice z = ${z} first`);
    return;
  }
  const filename = state.filename;
  const [nx, ny] = state.info.shape;
  propagationCounter += 1;
  const id = propagationCounter;
  const run = { id, controller: new AbortController(), t0: performance.now(), done: 0, total: null, received: 0 };
  run.timer = setInterval(() => propagation === run && showProgress(), 250);
  propagation = run;
  state.propagating = true;
  state.lastPropagation = null;
  showMaskMesh(null);
  showProgress();
  updateExportState();

  const current = () => id === propagationCounter && state.filename === filename;
  try {
    const result = await propagateFrom(prompt, state.info, filename, PROPAGATE_MAX_STEPS, {
      signal: run.controller.signal,
      onSlice: (sz, mask) => {
        if (!current() || mask.length !== nx * ny) return;
        renderer.setLabelSlice(sz, mask, state.activeLabel);
        noteMaskSlice(sz);
        run.received += 1;
        requestRender();
      },
      onProgress: (done, total) => {
        run.done = done ?? 0;
        run.total = total;
        showProgress();
      },
    });
    if (!current()) return;
    state.lastPropagation = {
      sliceRange: result.sliceRange,
      sliceCount: result.sliceCount,
      volumeMl: result.volumeMl,
      elapsedMs: result.elapsedMs,
    };
    endPropagation();
    showMaskMesh(result.mesh);
    updatePropagateInfo();
  } catch (err) {
    if (!current()) return;
    endPropagation();
    if (err.name === "AbortError") {
      const kept = run.received ? `; the ${run.received} slices that arrived stay` : "";
      const server = !serverRoutes().stream && segmenterMode() === "server"
        ? " The server may still finish this run in the background."
        : "";
      updatePropagateInfo(`Cancelled${kept}.${server}`);
    } else {
      console.warn("Propagation failed:", err);
      updatePropagateInfo(`Propagation failed: ${err.message}`);
    }
  } finally {
    if (current()) {
      updateMaskInfo();
      requestRender();
    }
  }
}

// --- Export (M7): the mask as NIfTI in the scan's original orientation (server route) ---
function updateExportState(text) {
  const routeReady = canExport();
  const hasMask = state.maskSlices.size > 0;
  els.exportBtn.disabled = !routeReady || !hasMask || state.propagating || !state.useGL;
  if (text !== undefined) {
    els.exportInfo.textContent = text;
    return;
  }
  els.exportInfo.textContent = !routeReady
    ? "Export needs the server's /export route"
    : hasMask
      ? "Save the mask as NIfTI"
      : "No mask to export yet";
}

async function runExport() {
  if (els.exportBtn.disabled) return;
  const filename = state.filename;
  els.exportBtn.disabled = true;
  updateExportState("Exporting…");
  try {
    const { name, bytes } = await exportMask(filename, renderer.labels);
    if (state.filename === filename) updateExportState(`Saved ${name} (${(bytes / 1024).toFixed(0)} kB)`);
  } catch (err) {
    console.warn("Export failed:", err);
    if (state.filename === filename) updateExportState(`Export failed: ${err.message}`);
  } finally {
    if (state.filename === filename) els.exportBtn.disabled = !canExport() || state.maskSlices.size === 0;
  }
}

// The 3D surface of the mask (Kane's setMaskMesh3D), in the colour of the mask label,
// so 2D and 3D show the same colour. Kept in state so a new skin surface keeps it.
function showMaskMesh(meshData) {
  state.maskMeshData = meshData ?? null;
  if (!three.scene) return;
  setMaskMesh3D(state.maskMeshData);
  if (three.maskMesh) {
    const [r, g, b] = LABEL_COLORS[state.activeLabel];
    const material = three.maskMesh.material;
    material.color.setRGB(r, g, b, THREE.SRGBColorSpace);
    material.emissive.setRGB(r * 0.35, g * 0.35, b * 0.35, THREE.SRGBColorSpace);
    // Drawn after the see-through skin (which writes no depth), so the many skin layers
    // in front of it no longer dim it; it still hides its own back side.
    material.transparent = true;
    material.opacity = 1;
    material.depthWrite = true;
    three.maskMesh.renderOrder = 2;
  }
}

// For checking in the browser console: medsam.promptsForSlice(), await medsam.benchmarkScroll()
window.medsam = {
  state,
  promptsForSlice,
  benchmarkScroll,
  perf,
  renderer,
  views,
  runPropagation,
  cancelPropagation,
  runExport,
  get three() {
    return three; // the 3D scene (defined further down)
  },
};

// --- Three.js 3D Surface Viewer ---
const three = {
  scene: new THREE.Scene(),
  camera: null,
  renderer: null,
  controls: null,
  surfaceMesh: null,
  maskMesh: null,
  crosshairGroup: new THREE.Group(),
};

function initThree() {
  const container = els.threeContainer;
  const w = Math.max(container.clientWidth, 300);
  const h = Math.max(container.clientHeight, 240);

  three.camera = new THREE.PerspectiveCamera(45, w / h, 0.1, 2000);
  three.camera.position.set(180, -180, 140);
  three.camera.up.set(0, 0, 1);

  three.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  three.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  three.renderer.setSize(w, h);
  container.appendChild(three.renderer.domElement);

  three.controls = new OrbitControls(three.camera, three.renderer.domElement);
  three.controls.enableDamping = true;
  three.controls.dampingFactor = 0.08;

  const hemi = new THREE.HemisphereLight(0xeef6ff, 0x222933, 0.9);
  const key = new THREE.DirectionalLight(0xffffff, 1.1);
  key.position.set(150, -200, 220);
  const rim = new THREE.DirectionalLight(0x7dd3fc, 0.45);
  rim.position.set(-180, 180, -100);
  three.scene.add(hemi, key, rim, three.crosshairGroup);

  const ro = new ResizeObserver(() => {
    const cw = container.clientWidth;
    const ch = container.clientHeight;
    if (cw > 0 && ch > 0) {
      three.camera.aspect = cw / ch;
      three.camera.updateProjectionMatrix();
      three.renderer.setSize(cw, ch);
    }
  });
  ro.observe(container);

  function animate() {
    requestAnimationFrame(animate);
    three.controls.update();
    three.renderer.render(three.scene, three.camera);
  }
  animate();
}

function update3DCrosshair() {
  if (!state.info) return;
  while (three.crosshairGroup.children.length > 0) {
    const obj = three.crosshairGroup.children.pop();
    obj.geometry?.dispose();
    obj.material?.dispose();
  }

  const [nx, ny, nz] = state.info.shape;
  const [sx, sy, sz] = state.info.spacing;
  const halfX = (nx - 1) * sx * 0.5;
  const halfY = (ny - 1) * sy * 0.5;
  const halfZ = (nz - 1) * sz * 0.5;

  const px = state.coords.x * sx - halfX;
  const py = state.coords.y * sy - halfY;
  const pz = state.coords.z * sz - halfZ;

  const lineMat = new THREE.LineBasicMaterial({
    color: 0xef4444,
    transparent: true,
    opacity: 0.75,
  });

  const axes = [
    [new THREE.Vector3(-halfX, py, pz), new THREE.Vector3(halfX, py, pz)],
    [new THREE.Vector3(px, -halfY, pz), new THREE.Vector3(px, halfY, pz)],
    [new THREE.Vector3(px, py, -halfZ), new THREE.Vector3(px, py, halfZ)],
  ];
  for (const pts of axes) {
    const geom = new THREE.BufferGeometry().setFromPoints(pts);
    three.crosshairGroup.add(new THREE.Line(geom, lineMat));
  }
}

async function refresh3DMesh(threshold = null) {
  if (!state.filename) return;
  els.meshStatusLabel.textContent = "Reconstructing...";
  const q = threshold !== null ? `?threshold=${encodeURIComponent(threshold)}` : "";
  const res = await fetch(`${API_BASE}/volumes/${encodeURIComponent(state.filename)}/mesh${q}`);
  const data = await res.json();

  state.threshold = data.threshold;
  els.thresholdSlider.value = Math.round(data.threshold);
  els.thresholdVal.textContent = Math.round(data.threshold);

  if (three.surfaceMesh) {
    three.scene.remove(three.surfaceMesh);
    three.surfaceMesh.geometry.dispose();
    three.surfaceMesh.material.dispose();
    three.surfaceMesh = null;
  }

  if (data.face_count === 0) {
    els.meshStats.textContent = "0 tris";
    els.meshStatusLabel.textContent = "Empty (adjust threshold)";
    return;
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute(
    "position",
    new THREE.BufferAttribute(new Float32Array(data.vertices), 3)
  );
  geom.setIndex(new THREE.BufferAttribute(new Uint32Array(data.faces), 1));
  geom.computeVertexNormals();

  const mat = new THREE.MeshStandardMaterial({
    color: 0xd6cfc2,
    roughness: 0.55,
    metalness: 0.05,
    side: THREE.DoubleSide,
    wireframe: state.wireframe,
  });

  three.surfaceMesh = new THREE.Mesh(geom, mat);
  three.scene.add(three.surfaceMesh);

  // Fit camera distance nicely to bounding sphere on first load
  geom.computeBoundingSphere();
  if (geom.boundingSphere && three.camera) {
    const r = Math.max(geom.boundingSphere.radius, 10);
    const dist = r * 2.5;
    if (threshold === null) {
      three.camera.position.set(dist * 0.75, -dist * 0.75, dist * 0.55);
      three.controls.target.set(0, 0, 0);
      three.controls.update();
    }
  }

  els.meshStats.textContent = `${(data.face_count / 1000).toFixed(1)}k tris`;
  els.meshStatusLabel.textContent = `Threshold = ${Math.round(data.threshold)}`;
}

function setMaskMesh3D(meshData) {
  if (three.maskMesh) {
    three.scene.remove(three.maskMesh);
    three.maskMesh.geometry.dispose();
    three.maskMesh.material.dispose();
    three.maskMesh = null;
  }

  const hasMask = meshData && meshData.face_count > 0;
  if (three.surfaceMesh) {
    three.surfaceMesh.material.transparent = hasMask;
    three.surfaceMesh.material.opacity = hasMask ? 0.2 : 1.0;
    three.surfaceMesh.material.depthWrite = !hasMask;
    three.surfaceMesh.material.needsUpdate = true;
  }
  if (!hasMask) return;

  const geom = new THREE.BufferGeometry();
  geom.setAttribute("position", new THREE.BufferAttribute(new Float32Array(meshData.vertices), 3));
  geom.setIndex(new THREE.BufferAttribute(new Uint32Array(meshData.faces), 1));
  geom.computeVertexNormals();

  const mat = new THREE.MeshStandardMaterial({
    color: 0x38bdf8,
    roughness: 0.4,
    metalness: 0.05,
    side: THREE.DoubleSide,
    wireframe: state.wireframe,
  });
  three.maskMesh = new THREE.Mesh(geom, mat);
  three.scene.add(three.maskMesh);
}

// --- 2D Slice Viewer ---
async function init() {
  initThree();
  const res = await fetch(`${API_BASE}/volumes`);
  const data = await res.json();
  els.volumeSelect.innerHTML = "";
  for (const name of data.volumes) {
    const opt = document.createElement("option");
    opt.value = name;
    opt.textContent = name;
    els.volumeSelect.appendChild(opt);
  }
  if (data.volumes.length > 0) {
    await loadVolume(data.volumes[0]);
  }
}

async function loadVolume(filename) {
  state.filename = filename;
  state.useGL = false; // stop drawing the previous volume while this one loads
  const res = await fetch(`${API_BASE}/volumes/${encodeURIComponent(filename)}/info`);
  const info = await res.json();
  state.info = info;

  const [nx, ny, nz] = info.shape;
  state.coords = {
    x: Math.floor(nx / 2),
    y: Math.floor(ny / 2),
    z: Math.floor(nz / 2),
  };

  const span = Math.max(info.max_val - info.min_val, 1);
  els.windowSlider.min = 1;
  els.windowSlider.max = Math.ceil(span * 1.5);
  els.levelSlider.min = Math.floor(info.min_val);
  els.levelSlider.max = Math.ceil(info.max_val);

  els.thresholdSlider.min = Math.floor(info.min_val) + 1;
  els.thresholdSlider.max = Math.ceil(info.max_val) - 1;

  state.window = info.default_window;
  state.level = info.default_level;

  els.sagittalSlider.max = nx - 1;
  els.coronalSlider.max = ny - 1;
  els.axialSlider.max = nz - 1;

  els.metaShape.textContent = `${nx} × ${ny} × ${nz}`;
  els.metaSpacing.textContent = info.spacing.map((s) => s.toFixed(2)).join(" × ");
  els.metaRange.textContent = `${info.min_val.toFixed(0)} ~ ${info.max_val.toFixed(0)}`;

  // Points and masks belong to one volume; start empty
  state.prompts = [];
  state.lastMask = null;
  latestRequest.clear();
  resetPropagation();
  state.maskSlices.clear();
  updateExportState();

  // Whole volume into the GPU once (server /data, else frontend/dev/<name>.bin)
  let volume = null;
  if (renderer) {
    els.metaRender.textContent = "loading volume...";
    volume = await loadVolumeData(filename, info);
    if (state.filename !== filename) return; // another volume was picked meanwhile
    if (volume) {
      try {
        renderer.setVolume(volume.data, info.shape);
      } catch (err) {
        console.warn(err);
        volume = null;
      }
    }
  }
  if (state.filename !== filename) return;
  setRenderMode(Boolean(volume), volume?.source);

  syncUI();
  refreshAllPlanes();
  update3DCrosshair();
  refresh3DMesh(null);
}

function syncUI() {
  const { x, y, z } = state.coords;
  els.coordReadout.textContent = `Voxel: (${x}, ${y}, ${z})`;

  els.sagittalSlider.value = x;
  els.coronalSlider.value = y;
  els.axialSlider.value = z;

  els.sagittalVal.textContent = x;
  els.coronalVal.textContent = y;
  els.axialVal.textContent = z;

  els.sagittalLabel.textContent = `x = ${x}`;
  els.coronalLabel.textContent = `y = ${y}`;
  els.axialLabel.textContent = `z = ${z}`;

  els.windowSlider.value = Math.round(state.window);
  els.levelSlider.value = Math.round(state.level);
  els.windowVal.textContent = Math.round(state.window);
  els.levelVal.textContent = Math.round(state.level);

  updatePromptInfo();
  updateMaskInfo();
}

function getSliceIndex(plane) {
  if (plane === "axial") return state.coords.z;
  if (plane === "coronal") return state.coords.y;
  return state.coords.x;
}

function fetchPlane(plane) {
  if (!state.filename) return;
  if (state.useGL) {
    requestRender([plane]); // drawn in the browser, no server request
    return;
  }
  const idx = getSliceIndex(plane);
  const url =
    `${API_BASE}/volumes/${encodeURIComponent(state.filename)}/slice` +
    `?plane=${plane}&index=${idx}&window=${state.window}&level=${state.level}`;

  const img = new Image();
  img.onload = () => {
    state.images[plane] = img;
    drawPlane(plane);
  };
  img.src = url;
}

function refreshAllPlanes() {
  fetchPlane("axial");
  fetchPlane("coronal");
  fetchPlane("sagittal");
}

function drawPlane(plane) {
  if (state.useGL) {
    requestRender([plane]); // image, crosshair and points are drawn together
    return;
  }
  const canvas = els.canvases[plane];
  const img = state.images[plane];
  if (!img || !state.info) return;

  if (canvas.width !== img.width || canvas.height !== img.height) {
    canvas.width = img.width;
    canvas.height = img.height;
  }

  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0);

  const [nx, ny, nz] = state.info.shape;
  const { x, y, z } = state.coords;
  let cx = 0;
  let cy = 0;
  if (plane === "axial") {
    cx = x;
    cy = ny - 1 - y;
  } else if (plane === "coronal") {
    cx = x;
    cy = nz - 1 - z;
  } else {
    cx = y;
    cy = nz - 1 - z;
  }

  ctx.save();
  ctx.strokeStyle = "rgba(239, 68, 68, 0.85)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(cx + 0.5, 0);
  ctx.lineTo(cx + 0.5, canvas.height);
  ctx.moveTo(0, cy + 0.5);
  ctx.lineTo(canvas.width, cy + 0.5);
  ctx.stroke();
  ctx.restore();
}

function redrawCrosshairs() {
  drawPlane("axial");
  drawPlane("coronal");
  drawPlane("sagittal");
  update3DCrosshair();
}

function handleCanvasPointer(plane, event) {
  if (!state.info) return;
  if (state.useGL) {
    // Linked crosshair: a click in any view moves the other two views
    state.coords = views[plane].eventToVoxel(event, state.coords);
    syncUI();
    requestRender();
    update3DCrosshair();
    return;
  }
  const canvas = els.canvases[plane];
  const rect = canvas.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return;

  const px = clamp(
    Math.floor(((event.clientX - rect.left) / rect.width) * canvas.width),
    0,
    canvas.width - 1
  );
  const py = clamp(
    Math.floor(((event.clientY - rect.top) / rect.height) * canvas.height),
    0,
    canvas.height - 1
  );

  const [nx, ny, nz] = state.info.shape;
  if (plane === "axial") {
    state.coords.x = clamp(px, 0, nx - 1);
    state.coords.y = clamp(ny - 1 - py, 0, ny - 1);
    fetchPlane("coronal");
    fetchPlane("sagittal");
    drawPlane("axial");
  } else if (plane === "coronal") {
    state.coords.x = clamp(px, 0, nx - 1);
    state.coords.z = clamp(nz - 1 - py, 0, nz - 1);
    fetchPlane("axial");
    fetchPlane("sagittal");
    drawPlane("coronal");
  } else {
    state.coords.y = clamp(px, 0, ny - 1);
    state.coords.z = clamp(nz - 1 - py, 0, nz - 1);
    fetchPlane("axial");
    fetchPlane("coronal");
    drawPlane("sagittal");
  }
  syncUI();
  update3DCrosshair();
}

// Event bindings
els.volumeSelect.addEventListener("change", (e) => loadVolume(e.target.value));

els.axialSlider.addEventListener("input", (e) => {
  state.coords.z = Number(e.target.value);
  syncUI();
  fetchPlane("axial");
  redrawCrosshairs();
});
els.coronalSlider.addEventListener("input", (e) => {
  state.coords.y = Number(e.target.value);
  syncUI();
  fetchPlane("coronal");
  redrawCrosshairs();
});
els.sagittalSlider.addEventListener("input", (e) => {
  state.coords.x = Number(e.target.value);
  syncUI();
  fetchPlane("sagittal");
  redrawCrosshairs();
});

function onWLChange() {
  setWindowLevel(Number(els.windowSlider.value), Number(els.levelSlider.value));
}
els.windowSlider.addEventListener("input", onWLChange);
els.levelSlider.addEventListener("input", onWLChange);

els.resetWLBtn.addEventListener("click", () => {
  if (!state.info) return;
  setWindowLevel(state.info.default_window, state.info.default_level);
});

for (const btn of els.presetButtons) {
  btn.addEventListener("click", () => {
    const preset = WL_PRESETS[btn.dataset.preset];
    if (state.info && preset) setWindowLevel(preset.window, preset.level);
  });
}

els.thresholdSlider.addEventListener("input", (e) => {
  els.thresholdVal.textContent = e.target.value;
});
els.thresholdSlider.addEventListener("change", async (e) => {
  await refresh3DMesh(Number(e.target.value));
  if (state.maskMeshData) showMaskMesh(state.maskMeshData); // new skin surface: see-through again
});
els.wireframeToggle.addEventListener("change", (e) => {
  state.wireframe = e.target.checked;
  if (three.surfaceMesh) {
    three.surfaceMesh.material.wireframe = state.wireframe;
  }
  if (three.maskMesh) three.maskMesh.material.wireframe = state.wireframe;
});

els.opacitySlider.addEventListener("input", (e) => {
  state.maskOpacity = Number(e.target.value) / 100;
  els.opacityVal.textContent = `${e.target.value}%`;
  requestRender(); // one uniform: all three views change in the same frame (M6)
});

for (const plane of ["axial", "coronal", "sagittal"]) {
  const canvas = els.canvases[plane];
  let dragging = false;

  canvas.addEventListener("mousedown", (e) => {
    if (e.button === 2 && state.tool === "navigate") {
      e.preventDefault();
      startWLDrag(e); // right-drag: window/level
      return;
    }
    if (plane === "axial" && state.useGL && isPromptTool()) {
      if (e.button === 0 || e.button === 2) addPrompt(e); // one point per click, no dragging
      return;
    }
    if (e.button !== 0) return;
    dragging = true;
    handleCanvasPointer(plane, e);
  });
  canvas.addEventListener("contextmenu", (e) => e.preventDefault());
  window.addEventListener("mouseup", () => {
    dragging = false;
  });
  canvas.addEventListener("mousemove", (e) => {
    if (dragging) handleCanvasPointer(plane, e);
  });

  canvas.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      if (!state.info) return;
      const [nx, ny, nz] = state.info.shape;
      const delta = e.deltaY > 0 ? 1 : -1;
      if (plane === "axial") {
        state.coords.z = clamp(state.coords.z + delta, 0, nz - 1);
      } else if (plane === "coronal") {
        state.coords.y = clamp(state.coords.y + delta, 0, ny - 1);
      } else {
        state.coords.x = clamp(state.coords.x + delta, 0, nx - 1);
      }
      syncUI();
      fetchPlane(plane);
      redrawCrosshairs();
    },
    { passive: false }
  );
}

// Tools: buttons, keys N / I / E, Ctrl+Z to undo the last point
for (const btn of els.toolButtons) {
  btn.addEventListener("click", () => setTool(btn.dataset.tool));
}
els.undoPromptBtn.addEventListener("click", removeLastPrompt);
els.clearPromptsBtn.addEventListener("click", clearPrompts);
els.propagateBtn.addEventListener("click", () => runPropagation(state.coords.z));
els.cancelPropagateBtn.addEventListener("click", cancelPropagation);
els.exportBtn.addEventListener("click", runExport);
window.addEventListener("keydown", (e) => {
  if (e.target instanceof Element && e.target.closest("input, select, textarea")) return;
  const key = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && key === "z") {
    e.preventDefault();
    removeLastPrompt();
  } else if (!e.ctrlKey && !e.metaKey && !e.altKey) {
    if (key === "escape" && propagation) cancelPropagation();
    else if (key === "n" || key === "escape") setTool("navigate");
    else if (key === "i") setTool("include");
    else if (key === "e") setTool("exclude");
    else if (key === "p" && !els.propagateBtn.disabled) runPropagation(state.coords.z);
  }
});
setTool("navigate");
els.maskStatus.textContent = "checking server...";
detectSegmenter().then((mode) => {
  updateExportState();
  const server = mode === "server";
  els.maskStatus.textContent = server ? "SAM2 (server)" : "fake segmenter";
  els.maskStatus.title = server
    ? "Masks come from SAM2 on the server (/segment, /propagate)"
    : "The server has no /segment route, so a disc around the points stands in for SAM2";
});

init();
