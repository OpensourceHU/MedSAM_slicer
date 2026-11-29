// One WebGL2 renderer shared by all three slice views.
//
// The volume and the label (mask) volume live in GPU memory ONCE, as 3D textures.
// Each slice view asks this renderer to draw its slice into a corner of one
// hidden WebGL canvas and then copies that picture onto its own 2D canvas.
// (Three separate WebGL views would need three copies of the volume on the GPU,
// up to 1 GB for a large CT; WebGL contexts cannot share textures.)
//
// The fragment shader does everything per pixel:
//   1. find which voxel this screen pixel shows (plane, slice, optional mirror)
//   2. read the intensity (texelFetch on the R32F texture) and apply window/level
//   3. read the label (R8UI texture) and blend its colour with the chosen opacity

const VERTEX_SHADER = `#version 300 es
// One triangle that covers the whole viewport; no vertex buffer needed.
out vec2 vUV; // (0,0) = top-left of the view, (1,1) = bottom-right
void main() {
  vec2 pos = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)); // (0,0) (2,0) (0,2)
  vUV = vec2(pos.x, 1.0 - pos.y); // flip y: WebGL's y points up, screen rows point down
  gl_Position = vec4(pos * 2.0 - 1.0, 0.0, 1.0);
}`;

const FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler3D;
precision highp usampler3D;

uniform sampler3D uVolume;   // R32F: one intensity per voxel
uniform usampler3D uLabels;  // R8UI: one label per voxel (0 = no mask)
uniform ivec3 uShape;        // nx, ny, nz
uniform int uPlane;          // 0 axial, 1 coronal, 2 sagittal
uniform int uIndex;          // slice number in that plane
uniform bool uFlipCol;       // mirror the view left-right (display convention)
uniform float uWindow;
uniform float uLevel;
uniform float uOpacity;      // mask opacity 0..1
uniform vec3 uColors[8];     // colour per label; index 0 unused

in vec2 vUV;
out vec4 outColor;

void main() {
  // Columns and rows of this view in voxels
  int cols = (uPlane == 2) ? uShape.y : uShape.x;
  int rows = (uPlane == 0) ? uShape.y : uShape.z;
  int col = min(int(vUV.x * float(cols)), cols - 1);
  int row = min(int(vUV.y * float(rows)), rows - 1);
  if (uFlipCol) col = cols - 1 - col;

  // Screen (col, row) -> voxel. The highest y (anterior) or z (superior) is at the top.
  ivec3 v;
  if (uPlane == 0) {        // axial: columns = x, rows = y
    v = ivec3(col, uShape.y - 1 - row, uIndex);
  } else if (uPlane == 1) { // coronal: columns = x, rows = z
    v = ivec3(col, uIndex, uShape.z - 1 - row);
  } else {                  // sagittal: columns = y, rows = z
    v = ivec3(uIndex, col, uShape.z - 1 - row);
  }

  float value = texelFetch(uVolume, v, 0).r;
  // Same formula as the backend's apply_window_level
  float grey = clamp((value - (uLevel - 0.5 * uWindow)) / max(uWindow, 1e-6), 0.0, 1.0);
  vec3 color = vec3(grey);

  uint label = texelFetch(uLabels, v, 0).r;
  if (label > 0u) {
    color = mix(color, uColors[min(int(label), 7)], uOpacity);
  }
  outColor = vec4(color, 1.0);
}`;

const PLANES = { axial: 0, coronal: 1, sagittal: 2 };

// Label colours (label 1 = amber, then blue, magenta, lime, orange, violet, teal)
export const LABEL_COLORS = [
  [0, 0, 0],
  [0.96, 0.62, 0.04],
  [0.22, 0.74, 0.97],
  [0.93, 0.29, 0.6],
  [0.52, 0.8, 0.09],
  [0.98, 0.45, 0.09],
  [0.55, 0.36, 0.96],
  [0.08, 0.72, 0.65],
];

function compile(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    throw new Error(gl.getShaderInfoLog(shader));
  }
  return shader;
}

export class VolumeRenderer {
  constructor() {
    this.canvas = document.createElement("canvas"); // hidden, never added to the page
    const gl = this.canvas.getContext("webgl2", { antialias: false, preserveDrawingBuffer: true });
    if (!gl) throw new Error("WebGL2 is not available in this browser");
    this.gl = gl;

    const program = gl.createProgram();
    gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, VERTEX_SHADER));
    gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(program));
    }
    this.program = program;
    this.u = {};
    for (const name of ["uVolume", "uLabels", "uShape", "uPlane", "uIndex", "uFlipCol", "uWindow", "uLevel", "uOpacity", "uColors"]) {
      this.u[name] = gl.getUniformLocation(program, name);
    }
    this.vao = gl.createVertexArray(); // empty, but WebGL2 wants one bound to draw
    this.volumeTex = null;
    this.labelTex = null;
    this.shape = null;
    this.labels = null; // CPU copy of the label volume (Uint8Array, x fastest)
  }

  static newTexture(gl) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_3D, tex);
    // Float and integer textures are read exactly with texelFetch; no filtering
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    for (const p of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) {
      gl.texParameteri(gl.TEXTURE_3D, p, gl.CLAMP_TO_EDGE);
    }
    return tex;
  }

  // Upload the whole volume once (Float32Array, x fastest) and an empty label volume.
  setVolume(data, shape) {
    const gl = this.gl;
    const [nx, ny, nz] = shape;
    const max = gl.getParameter(gl.MAX_3D_TEXTURE_SIZE);
    if (Math.max(nx, ny, nz) > max) {
      throw new Error(`Volume ${nx}×${ny}×${nz} is larger than this GPU's 3D texture limit (${max})`);
    }
    if (this.volumeTex) gl.deleteTexture(this.volumeTex);
    if (this.labelTex) gl.deleteTexture(this.labelTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);

    this.volumeTex = VolumeRenderer.newTexture(gl);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.R32F, nx, ny, nz, 0, gl.RED, gl.FLOAT, data);

    this.labels = new Uint8Array(nx * ny * nz);
    this.labelTex = VolumeRenderer.newTexture(gl);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.R8UI, nx, ny, nz, 0, gl.RED_INTEGER, gl.UNSIGNED_BYTE, this.labels);

    this.shape = shape;
  }

  // Put one axial slice of a mask into the label volume.
  // mask: Uint8Array(nx * ny), x fastest, non-zero = inside. Voxels of this label
  // outside the new mask are cleared; other labels are left alone.
  setLabelSlice(z, mask, label = 1) {
    const gl = this.gl;
    const [nx, ny] = this.shape;
    const slice = this.labels.subarray(z * nx * ny, (z + 1) * nx * ny);
    for (let i = 0; i < slice.length; i++) {
      if (mask && mask[i]) slice[i] = label;
      else if (slice[i] === label) slice[i] = 0;
    }
    gl.bindTexture(gl.TEXTURE_3D, this.labelTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, z, nx, ny, 1, gl.RED_INTEGER, gl.UNSIGNED_BYTE, slice);
  }

  clearLabels() {
    if (!this.labels) return;
    const gl = this.gl;
    const [nx, ny, nz] = this.shape;
    this.labels.fill(0);
    gl.bindTexture(gl.TEXTURE_3D, this.labelTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, 0, nx, ny, nz, gl.RED_INTEGER, gl.UNSIGNED_BYTE, this.labels);
  }

  // Number of voxels with a label on one axial slice.
  labelCount(z) {
    if (!this.labels) return 0;
    const [nx, ny] = this.shape;
    let n = 0;
    const slice = this.labels.subarray(z * nx * ny, (z + 1) * nx * ny);
    for (let i = 0; i < slice.length; i++) if (slice[i]) n++;
    return n;
  }

  // Draw one view into the bottom-left w×h pixels of the hidden canvas.
  // The caller copies that region right away (SliceView.render).
  draw(params, w, h) {
    const gl = this.gl;
    // Grow the hidden canvas when a view needs more room (never shrink: resizing is costly)
    if (this.canvas.width < w || this.canvas.height < h) {
      this.canvas.width = Math.max(this.canvas.width, w);
      this.canvas.height = Math.max(this.canvas.height, h);
    }
    const u = this.u;
    gl.viewport(0, 0, w, h);
    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_3D, this.volumeTex);
    gl.uniform1i(u.uVolume, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_3D, this.labelTex);
    gl.uniform1i(u.uLabels, 1);
    gl.uniform3i(u.uShape, ...this.shape);
    gl.uniform1i(u.uPlane, PLANES[params.plane]);
    gl.uniform1i(u.uIndex, params.index);
    gl.uniform1i(u.uFlipCol, params.flipCol ? 1 : 0);
    gl.uniform1f(u.uWindow, params.window);
    gl.uniform1f(u.uLevel, params.level);
    gl.uniform1f(u.uOpacity, params.opacity);
    gl.uniform3fv(u.uColors, LABEL_COLORS.flat());
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}
