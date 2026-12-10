/**
 * three.js scene for the offline simulator: robot model, programmed path,
 * executed TCP trace, targets and work object frames. Units are millimetres,
 * Z is up (robot base frame = world).
 */

import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { CSS2DObject, CSS2DRenderer } from "three/addons/renderers/CSS2DRenderer.js";
import { Line2 } from "three/addons/lines/Line2.js";
import { LineGeometry } from "three/addons/lines/LineGeometry.js";
import { LineMaterial } from "three/addons/lines/LineMaterial.js";
import { fkFrames } from "./kinematics.js";
import { CELL_COLLISION, CELL_CUT, CELL_RAPID, CELL_UNCUT, cutterAxisUpLocal } from "./stock.js";

export const KIND_COLORS = { J: 0xe37400, AbsJ: 0xe37400, L: 0x1a73e8, C: 0x9334e6, Wait: 0x80868b };
const ERROR_COLOR = 0xd93025;

const toQuat = (q) => new THREE.Quaternion(q[1], q[2], q[3], q[0]);

function applyPose(obj, pose) {
  obj.position.set(pose.p[0], pose.p[1], pose.p[2]);
  obj.quaternion.copy(toQuat(pose.q));
}

function triad(size, opacity = 1) {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute([0, 0, 0, size, 0, 0, 0, 0, 0, 0, size, 0, 0, 0, 0, 0, 0, size], 3));
  geo.setAttribute("color", new THREE.Float32BufferAttribute([1, 0.2, 0.2, 1, 0.2, 0.2, 0.2, 0.75, 0.2, 0.2, 0.75, 0.2, 0.25, 0.45, 1, 0.25, 0.45, 1], 3));
  const mat = new THREE.LineBasicMaterial({ vertexColors: true, transparent: opacity < 1, opacity });
  return new THREE.LineSegments(geo, mat);
}

function cyl(r, len, axis, mat, center = [0, 0, 0]) {
  const mesh = new THREE.Mesh(new THREE.CylinderGeometry(r, r, len, 32), mat);
  if (axis === "x") mesh.rotation.z = -Math.PI / 2;
  if (axis === "z") mesh.rotation.x = Math.PI / 2;
  mesh.position.set(...center);
  return mesh;
}

function box(sx, sy, sz, center, mat) {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(sx, sy, sz), mat);
  mesh.position.set(...center);
  return mesh;
}

/** Simplified IRB 2400 geometry, one group per kinematic link frame. */
function buildRobot(model) {
  const orange = new THREE.MeshStandardMaterial({ color: 0xf08a24, roughness: 0.5, metalness: 0.1 });
  const dark = new THREE.MeshStandardMaterial({ color: 0x3c4043, roughness: 0.7, metalness: 0.2 });
  const steel = new THREE.MeshStandardMaterial({ color: 0xb0b6bd, roughness: 0.35, metalness: 0.6 });
  const { a1, d1, a2, a3, d4, d6 } = model;
  const root = new THREE.Group();

  const base = new THREE.Group();
  base.add(box(460, 460, 40, [0, 0, 20], dark));
  base.add(cyl(190, 200, "z", dark, [0, 0, 140]));
  root.add(base);

  const links = Array.from({ length: 6 }, () => new THREE.Group());
  // Link 1: turntable + column up to axis 2.
  links[0].add(cyl(175, 120, "z", orange, [0, 0, 300]));
  links[0].add(box(300, 250, d1 - 360, [a1 * 0.4, 0, (360 + d1) / 2], orange));
  links[0].add(cyl(115, 300, "y", dark, [a1, 0, d1]));
  // Link 2: upper arm.
  links[1].add(box(140, 110, a2, [0, 0, a2 / 2], orange));
  links[1].add(cyl(100, 230, "y", orange, [0, 0, a2]));
  // Link 3: elbow housing, motor package, forearm tube.
  links[2].add(box(190, 170, 180, [-95, 0, a3 * 0.55], orange));
  links[2].add(cyl(62, d4 - 60, "x", orange, [(d4 - 60) / 2, 0, a3]));
  // Link 4: wrist fork.
  links[3].add(cyl(62, 70, "x", orange, [-45, 0, 0]));
  links[3].add(box(50, 18, 110, [0, 50, 0], orange));
  links[3].add(box(50, 18, 110, [0, -50, 0], orange));
  // Link 5: wrist pitch body.
  links[4].add(cyl(48, 90, "y", dark, [0, 0, 0]));
  links[4].add(cyl(40, d6 - 12, "x", orange, [(d6 - 12) / 2, 0, 0]));
  // Link 6: tool flange.
  links[5].add(cyl(42, 12, "x", steel, [-6, 0, 0]));
  links.forEach((l) => root.add(l));
  root.traverse((o) => { if (o.isMesh) o.castShadow = true; });

  return {
    root,
    setJoints(j) {
      const { links: frames } = fkFrames(model, j);
      frames.forEach((f, i) => applyPose(links[i], f));
    },
  };
}

export const DEFAULT_TRACE_COLOR = "#00c853";

export function createViewer(container, model, { onPick, traceColor = DEFAULT_TRACE_COLOR } = {}) {
  THREE.Object3D.DEFAULT_UP.set(0, 0, 1);

  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  container.appendChild(renderer.domElement);
  const labelRenderer = new CSS2DRenderer();
  labelRenderer.domElement.className = "sim-labels";
  container.appendChild(labelRenderer.domElement);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(40, 1, 10, 60000);
  camera.up.set(0, 0, 1);
  camera.position.set(2800, -2600, 2100);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.target.set(700, 0, 600);
  controls.update();

  scene.add(new THREE.HemisphereLight(0xffffff, 0x8a95a5, 0.85));
  const sun = new THREE.DirectionalLight(0xfffdf8, 1.85);
  sun.position.set(2200, -1400, 1800);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.bias = -0.0005;
  sun.shadow.normalBias = 1.5;
  scene.add(sun);
  scene.add(sun.target);
  const fill = new THREE.DirectionalLight(0xd8e8ff, 0.32);
  fill.position.set(-1800, 1600, 1200);
  scene.add(fill);

  let grid = null;
  const axes = new THREE.AxesHelper(250);
  scene.add(axes);

  const robot = buildRobot(model);
  scene.add(robot.root);

  const toolGroup = new THREE.Group();
  scene.add(toolGroup);
  let toolKey = null;
  let cutterSpec = null;

  const stockGroup = new THREE.Group();
  scene.add(stockGroup);
  let stockState = null;

  const overlay = new THREE.Group();
  scene.add(overlay);
  let traceGeo = null;
  let traceSegments = 0;
  // Executed TCP trace: a 3 px "fat" line in one colour (WebGL lines are 1 px).
  const traceMat = new LineMaterial({ color: new THREE.Color(traceColor), linewidth: 3, worldUnits: false });
  traceMat.userData.shared = true;
  let pickables = [];
  let pathLine = null;
  let traceLine = null;
  let targetsGroup = null;
  let labelsGroup = null;
  let pathBox = null;
  let currentDark = false;
  const options = { robot: true, targets: true, labels: true, path: true, stock: true, trace: true };

  let pending = false;
  function requestRender() {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      renderer.render(scene, camera);
      labelRenderer.render(scene, camera);
    });
  }
  controls.addEventListener("change", requestRender);

  const ro = new ResizeObserver(() => {
    const w = Math.max(1, container.clientWidth);
    const h = Math.max(1, container.clientHeight);
    renderer.setSize(w, h);
    labelRenderer.setSize(w, h);
    traceMat.resolution.set(w, h);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    requestRender();
  });
  ro.observe(container);

  // Click (not drag) on a target -> onPick(target)
  const raycaster = new THREE.Raycaster();
  let downAt = null;
  renderer.domElement.addEventListener("pointerdown", (e) => { downAt = [e.clientX, e.clientY]; });
  renderer.domElement.addEventListener("pointerup", (e) => {
    if (!downAt || Math.hypot(e.clientX - downAt[0], e.clientY - downAt[1]) > 4) return;
    const rect = renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    // Point picking tolerance ~6 px at the target's distance.
    const dist = camera.position.distanceTo(controls.target);
    raycaster.params.Points.threshold = (dist * Math.tan((camera.fov * Math.PI) / 360) * 2 * 6) / rect.height;
    const visible = pickables.filter((o) => o.visible && o.parent?.visible !== false);
    const hit = raycaster.intersectObjects(visible, false)[0];
    if (!hit || !onPick) return;
    const t = hit.object.userData.targets ? hit.object.userData.targets[hit.index] : hit.object.userData.target;
    if (t) onPick(t);
  });

  function clearOverlay() {
    overlay.traverse((o) => {
      o.geometry?.dispose?.();
      if (o.material && !o.material.userData?.shared) o.material.dispose?.();
      if (o.isCSS2DObject) o.element.remove();
    });
    overlay.clear();
    pickables = [];
    traceGeo = null;
    pathLine = null;
    traceLine = null;
    targetsGroup = null;
    labelsGroup = null;
    pathBox = null;
  }

  function addLabel(parent, text, pos, cls, target) {
    const el = document.createElement("div");
    el.className = `sim-label ${cls || ""}`.trim();
    el.textContent = text;
    if (target && onPick) {
      el.addEventListener("click", () => onPick(target));
    }
    const obj = new CSS2DObject(el);
    obj.position.set(pos[0], pos[1], pos[2]);
    parent.add(obj);
    return obj;
  }

  const sphereGeo = new THREE.SphereGeometry(9, 16, 12);
  const sphereMats = {
    ok: new THREE.MeshBasicMaterial({ color: 0x0b8043 }),
    cir: new THREE.MeshBasicMaterial({ color: 0x9334e6 }),
    bad: new THREE.MeshBasicMaterial({ color: ERROR_COLOR }),
  };
  Object.values(sphereMats).forEach((m) => { m.userData.shared = true; });

  function setResult(result) {
    clearOverlay();
    const { samples, segments, targets, wobjs } = result;

    // Programmed path (faded) + executed trace (solid), sharing vertices.
    const n = samples.length;
    const pos = new Float32Array(n * 3);
    const col = new Float32Array(n * 3);
    const c = new THREE.Color();
    for (let i = 0; i < n; i++) {
      const s = samples[i];
      pos.set(s.p, i * 3);
      const seg = s.seg >= 0 ? segments[s.seg] : null;
      c.setHex(!seg ? KIND_COLORS.J : seg.ok ? KIND_COLORS[seg.kind] ?? 0x888888 : ERROR_COLOR);
      col.set([c.r, c.g, c.b], i * 3);
    }
    const posAttr = new THREE.BufferAttribute(pos, 3);
    const colAttr = new THREE.BufferAttribute(col, 3);
    const pathGeo = new THREE.BufferGeometry();
    pathGeo.setAttribute("position", posAttr);
    pathGeo.setAttribute("color", colAttr);
    pathLine = new THREE.Line(pathGeo, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.45 }));
    overlay.add(pathLine);
    pathGeo.computeBoundingBox();
    pathBox = pathGeo.boundingBox.clone();
    traceGeo = new LineGeometry();
    traceGeo.setPositions(n > 1 ? pos : new Float32Array([...pos, ...pos]));
    traceSegments = Math.max(1, n - 1);
    traceGeo.instanceCount = 0;
    traceLine = new Line2(traceGeo, traceMat);
    traceLine.renderOrder = 2;
    overlay.add(traceLine);

    // Targets. Programs that compute their points (loops, Offs, functions)
    // create thousands of them, so: one dot per unique position, and labels +
    // frames only for named targets (p10, pPick{2}, ...).
    targetsGroup = new THREE.Group();
    labelsGroup = new THREE.Group();
    overlay.add(targetsGroup, labelsGroup);
    const seenPos = new Set();
    const seenName = new Set();
    const dots = [];
    const NAMED = /^[A-Za-z_][A-Za-z0-9_]*(\{[^}]*\})?$/;
    for (const t of targets) {
      const key = t.pose.p.map((v) => v.toFixed(1)).join(",");
      if (!seenPos.has(key) || !t.ok) {
        seenPos.add(key);
        dots.push(t);
      }
      if (!NAMED.test(t.label || "") || seenName.has(t.label)) continue;
      seenName.add(t.label);
      if (seenName.size <= 150) {
        const fr = triad(45, 0.85);
        applyPose(fr, t.pose);
        targetsGroup.add(fr);
        addLabel(labelsGroup, t.label, t.pose.p, t.ok ? (t.role === "cir" ? "cir" : "") : "bad", t);
      }
    }
    if (dots.length) {
      const dpos = new Float32Array(dots.length * 3);
      const dcol = new Float32Array(dots.length * 3);
      dots.forEach((t, i) => {
        dpos.set(t.pose.p, i * 3);
        c.setHex(!t.ok ? ERROR_COLOR : t.role === "cir" ? 0x9334e6 : 0x0b8043);
        dcol.set([c.r, c.g, c.b], i * 3);
      });
      const dgeo = new THREE.BufferGeometry();
      dgeo.setAttribute("position", new THREE.BufferAttribute(dpos, 3));
      dgeo.setAttribute("color", new THREE.BufferAttribute(dcol, 3));
      const many = dots.length > 300;
      const points = new THREE.Points(dgeo, new THREE.PointsMaterial({
        size: many ? 3 : 7, sizeAttenuation: false, vertexColors: true, transparent: many, opacity: many ? 0.6 : 1,
      }));
      points.userData.targets = dots;
      targetsGroup.add(points);
      pickables.push(points);
      // Errors always get a big marker + label, even in dense programs.
      for (const t of dots.filter((d) => !d.ok)) {
        const mesh = new THREE.Mesh(sphereGeo, sphereMats.bad);
        mesh.position.set(...t.pose.p);
        mesh.userData.target = t;
        overlay.add(mesh);
        pickables.push(mesh);
        if (!seenName.has(t.label)) addLabel(overlay, t.label, t.pose.p, "bad", t);
      }
    }

    // Work object frames.
    for (const w of wobjs) {
      if (w.name === "wobj0") continue;
      const fr = triad(160);
      applyPose(fr, w.frame);
      overlay.add(fr);
      addLabel(labelsGroup, w.name, w.frame.p, "wobj");
    }
    applyOptions();
    requestRender();
  }

  const srgbToLin = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));

  function cellAo(heights, xs, ys, nx, ny, ix, iy) {
    const x0 = Math.max(0, ix - 2);
    const x1 = Math.min(nx - 1, ix + 2);
    const y0 = Math.max(0, iy - 2);
    const y1 = Math.min(ny - 1, iy + 2);
    const row = iy * nx;
    const dxL = xs[ix] - xs[x0];
    const dxR = xs[x1] - xs[ix];
    const dyL = ys[iy] - ys[y0];
    const dyR = ys[y1] - ys[iy];
    const hx = (dxL + dxR) > 1e-6 ? (heights[row + x0] * dxR + heights[row + x1] * dxL) / (dxL + dxR) : heights[row + ix];
    const hy = (dyL + dyR) > 1e-6 ? (heights[y0 * nx + ix] * dyR + heights[y1 * nx + ix] * dyL) / (dyL + dyR) : heights[row + ix];
    const curv = heights[row + ix] - 0.5 * (hx + hy);
    return Math.min(1.12, Math.max(0.62, 1 + (curv < 0 ? curv * 0.06 : curv * 0.025)));
  }

  function writeCellColor(colArr, outIdx, h, sz, flag, dark, depthScale = sz) {
    let r, g, b;
    if (flag & CELL_COLLISION) {
      r = 0.90; g = 0.22; b = 0.21;
    } else if (flag & CELL_RAPID) {
      r = 0.96; g = 0.49; b = 0.00;
    } else if (flag & CELL_CUT) {
      const d = Math.min(1, Math.max(0, (sz - h) / Math.max(1, depthScale)));
      if (d <= 0.5) {
        const t = d * 2;
        r = 0.733 + (0.392 - 0.733) * t;
        g = 0.886 + (0.690 - 0.886) * t;
        b = 0.969 + (0.878 - 0.969) * t;
      } else {
        const t = (d - 0.5) * 2;
        r = 0.392 + (0.157 - 0.392) * t;
        g = 0.690 + (0.435 - 0.690) * t;
        b = 0.878 + (0.690 - 0.878) * t;
      }
    } else if (dark) {
      r = 0.816; g = 0.800; b = 0.765;
    } else {
      r = 0.957; g = 0.945; b = 0.918;
    }
    colArr[outIdx] = srgbToLin(r);
    colArr[outIdx + 1] = srgbToLin(g);
    colArr[outIdx + 2] = srgbToLin(b);
  }

  function updateTopNormals(st, ix0, ix1, iy0, iy1) {
    const { nx, ny, xs, ys, heights, flags } = st.sim;
    const nrm = st.topGeo.attributes.normal.array;
    const xStart = Math.max(0, ix0 - 1);
    const xEnd = Math.min(nx - 1, ix1 + 1);
    const yStart = Math.max(0, iy0 - 1);
    const yEnd = Math.min(ny - 1, iy1 + 1);

    for (let iy = yStart; iy <= yEnd; iy++) {
      const yPrev = Math.max(0, iy - 1);
      const yNext = Math.min(ny - 1, iy + 1);
      const dySpan = ys[yNext] - ys[yPrev] || 1;
      const row = iy * nx;
      for (let ix = xStart; ix <= xEnd; ix++) {
        const idx = row + ix;
        const o = idx * 3;
        if (flags[idx] === CELL_UNCUT) {
          nrm[o] = 0;
          nrm[o + 1] = 0;
          nrm[o + 2] = 1;
          continue;
        }
        const xPrev = Math.max(0, ix - 1);
        const xNext = Math.min(nx - 1, ix + 1);
        const dxSpan = xs[xNext] - xs[xPrev] || 1;
        const dhdx = (heights[row + xNext] - heights[row + xPrev]) / dxSpan;
        const dhdy = (heights[yNext * nx + ix] - heights[yPrev * nx + ix]) / dySpan;
        const invL = 1 / Math.hypot(-dhdx, -dhdy, 1);
        nrm[o] = -dhdx * invL;
        nrm[o + 1] = -dhdy * invL;
        nrm[o + 2] = invL;
      }
    }
  }

  function updateTopIndices(st, ix0, ix1, iy0, iy1) {
    const { nx, ny, heights } = st.sim;
    const indices = st.topGeo.index.array;
    const qX0 = Math.max(0, ix0 - 1);
    const qX1 = Math.min(nx - 2, ix1);
    const qY0 = Math.max(0, iy0 - 1);
    const qY1 = Math.min(ny - 2, iy1);
    const quadsX = nx - 1;

    for (let iy = qY0; iy <= qY1; iy++) {
      const row = iy * nx;
      const qRow = iy * quadsX;
      for (let ix = qX0; ix <= qX1; ix++) {
        const a = row + ix;
        const b = a + 1;
        const c = a + nx + 1;
        const d = a + nx;
        const ptr = (qRow + ix) * 6;
        if (Math.abs(heights[a] - heights[c]) <= Math.abs(heights[b] - heights[d])) {
          indices[ptr] = a; indices[ptr + 1] = b; indices[ptr + 2] = c;
          indices[ptr + 3] = a; indices[ptr + 4] = c; indices[ptr + 5] = d;
        } else {
          indices[ptr] = a; indices[ptr + 1] = b; indices[ptr + 2] = d;
          indices[ptr + 3] = b; indices[ptr + 4] = c; indices[ptr + 5] = d;
        }
      }
    }
  }

  function rebuildSides(st) {
    const { sx, sz, nx, ny, xs, ys, heights, flags, depthScale } = st.sim;
    const cutRow = st.cutRow;
    const pos = st.sidesGeo.attributes.position.array;
    const nrm = st.sidesGeo.attributes.normal.array;
    const col = st.sidesGeo.attributes.color.array;
    const dark = currentDark;
    const isCutaway = cutRow < ny - 1;
    const capC = dark
      ? [srgbToLin(0.72), srgbToLin(0.67), srgbToLin(0.58)]
      : [srgbToLin(0.88), srgbToLin(0.82), srgbToLin(0.70)];
    const foamC = dark
      ? [srgbToLin(0.816), srgbToLin(0.800), srgbToLin(0.765)]
      : [srgbToLin(0.957), srgbToLin(0.945), srgbToLin(0.918)];
    const tmpC = [0, 0, 0, 0, 0, 0];
    let v = 0;

    const pushVert = (x, y, z, nxv, nyv, nzv, r, g, b) => {
      const o = v * 3;
      pos[o] = x; pos[o + 1] = y; pos[o + 2] = z;
      nrm[o] = nxv; nrm[o + 1] = nyv; nrm[o + 2] = nzv;
      col[o] = r; col[o + 1] = g; col[o + 2] = b;
      v++;
    };

    const pushQuad = (x0, y0, z0, x1, y1, z1, x2, y2, z2, x3, y3, z3, nxv, nyv, nzv, r0, g0, b0, r1, g1, b1) => {
      pushVert(x0, y0, z0, nxv, nyv, nzv, r0, g0, b0);
      pushVert(x1, y1, z1, nxv, nyv, nzv, r1, g1, b1);
      pushVert(x2, y2, z2, nxv, nyv, nzv, r1, g1, b1);
      pushVert(x0, y0, z0, nxv, nyv, nzv, r0, g0, b0);
      pushVert(x2, y2, z2, nxv, nyv, nzv, r1, g1, b1);
      pushVert(x3, y3, z3, nxv, nyv, nzv, r0, g0, b0);
    };

    // Front wall (iy = 0, normal -Y)
    for (let ix = 0; ix < nx - 1; ix++) {
      const i0 = ix;
      const i1 = ix + 1;
      writeCellColor(tmpC, 0, heights[i0], sz, flags[i0], dark, depthScale);
      writeCellColor(tmpC, 3, heights[i1], sz, flags[i1], dark, depthScale);
      pushQuad(
        xs[ix], 0, 0,
        xs[ix + 1], 0, 0,
        xs[ix + 1], 0, heights[i1],
        xs[ix], 0, heights[i0],
        0, -1, 0,
        tmpC[0], tmpC[1], tmpC[2], tmpC[3], tmpC[4], tmpC[5]
      );
    }

    // Back / cutaway cap wall (iy = cutRow, normal +Y)
    const yBack = ys[cutRow];
    const backRow = cutRow * nx;
    for (let ix = 0; ix < nx - 1; ix++) {
      const i0 = backRow + ix;
      const i1 = backRow + ix + 1;
      if (isCutaway) {
        tmpC[0] = capC[0]; tmpC[1] = capC[1]; tmpC[2] = capC[2];
        tmpC[3] = capC[0]; tmpC[4] = capC[1]; tmpC[5] = capC[2];
      } else {
        writeCellColor(tmpC, 0, heights[i0], sz, flags[i0], dark, depthScale);
        writeCellColor(tmpC, 3, heights[i1], sz, flags[i1], dark, depthScale);
      }
      pushQuad(
        xs[ix + 1], yBack, 0,
        xs[ix], yBack, 0,
        xs[ix], yBack, heights[i0],
        xs[ix + 1], yBack, heights[i1],
        0, 1, 0,
        tmpC[3], tmpC[4], tmpC[5], tmpC[0], tmpC[1], tmpC[2]
      );
    }

    // Left wall (ix = 0, normal -X)
    for (let iy = 0; iy < cutRow; iy++) {
      const i0 = iy * nx;
      const i1 = (iy + 1) * nx;
      writeCellColor(tmpC, 0, heights[i0], sz, flags[i0], dark, depthScale);
      writeCellColor(tmpC, 3, heights[i1], sz, flags[i1], dark, depthScale);
      pushQuad(
        0, ys[iy + 1], 0,
        0, ys[iy], 0,
        0, ys[iy], heights[i0],
        0, ys[iy + 1], heights[i1],
        -1, 0, 0,
        tmpC[3], tmpC[4], tmpC[5], tmpC[0], tmpC[1], tmpC[2]
      );
    }

    // Right wall (ix = nx - 1, normal +X)
    for (let iy = 0; iy < cutRow; iy++) {
      const i0 = iy * nx + (nx - 1);
      const i1 = (iy + 1) * nx + (nx - 1);
      writeCellColor(tmpC, 0, heights[i0], sz, flags[i0], dark, depthScale);
      writeCellColor(tmpC, 3, heights[i1], sz, flags[i1], dark, depthScale);
      pushQuad(
        sx, ys[iy], 0,
        sx, ys[iy + 1], 0,
        sx, ys[iy + 1], heights[i1],
        sx, ys[iy], heights[i0],
        1, 0, 0,
        tmpC[0], tmpC[1], tmpC[2], tmpC[3], tmpC[4], tmpC[5]
      );
    }

    // Bottom face (z = 0, normal -Z)
    pushQuad(
      0, 0, 0,
      0, yBack, 0,
      sx, yBack, 0,
      sx, 0, 0,
      0, 0, -1,
      foamC[0], foamC[1], foamC[2], foamC[0], foamC[1], foamC[2]
    );

    st.sidesGeo.setDrawRange(0, v);
    st.sidesGeo.attributes.position.needsUpdate = true;
    st.sidesGeo.attributes.normal.needsUpdate = true;
    st.sidesGeo.attributes.color.needsUpdate = true;
  }

  function clearStock() {
    stockGroup.traverse((o) => {
      o.geometry?.dispose?.();
      o.material?.dispose?.();
    });
    stockGroup.clear();
    stockState = null;
  }

  function setStock(stockSim, displayOpts = {}) {
    clearStock();
    if (!stockSim) {
      requestRender();
      return;
    }
    applyPose(stockGroup, stockSim.config.frame);
    const { sx, sy, sz, nx, ny, xs, ys, heights, flags, depthScale } = stockSim;
    const xray = Boolean(displayOpts.xray);
    const section = typeof displayOpts.section === "number" ? displayOpts.section : 1;
    const contours = displayOpts.contours !== false;
    const cutRow = Math.min(ny - 1, Math.max(1, stockSim.yAxis.toNearest(section * sy)));

    const minorStep = depthScale <= 65 ? 5 : depthScale <= 160 ? 10 : 20;
    const majorStep = minorStep * 4;
    const uniforms = {
      uStockZ: { value: sz },
      uDepthScale: { value: depthScale },
      uMinorStep: { value: minorStep },
      uMajorStep: { value: majorStep },
      uContours: { value: contours ? 1.0 : 0.0 },
      uFoamColor: { value: new THREE.Color(currentDark ? 0xd0ccc3 : 0xf4f1ea) },
      uCutTop: { value: new THREE.Color(0xbbe2f7) },
      uCutMid: { value: new THREE.Color(0x64b0e0) },
      uCutBot: { value: new THREE.Color(0x286fb0) },
      uRapidColor: { value: new THREE.Color(0xf57c00) },
      uCollisionColor: { value: new THREE.Color(0xe53935) },
    };

    const topMat = new THREE.MeshStandardMaterial({
      roughness: 0.48,
      metalness: 0.04,
      shadowSide: THREE.DoubleSide,
      transparent: xray,
      opacity: xray ? 0.52 : 1.0,
      depthWrite: !xray,
    });
    topMat.customProgramCacheKey = () => "stock-heightfield-v1";
    topMat.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, uniforms);
      shader.vertexShader = shader.vertexShader
        .replace("#include <common>", [
          "#include <common>",
          "attribute float aAo;",
          "attribute vec2 aAlert;",
          "uniform float uStockZ;",
          "varying float vDepth;",
          "varying float vAo;",
          "varying vec2 vAlert;",
        ].join("\n"))
        .replace("#include <begin_vertex>", [
          "#include <begin_vertex>",
          "vDepth = uStockZ - position.z;",
          "vAo = aAo;",
          "vAlert = aAlert;",
        ].join("\n"));

      shader.fragmentShader = shader.fragmentShader
        .replace("#include <common>", [
          "#include <common>",
          "uniform float uDepthScale;",
          "uniform float uMinorStep;",
          "uniform float uMajorStep;",
          "uniform float uContours;",
          "uniform vec3 uFoamColor;",
          "uniform vec3 uCutTop;",
          "uniform vec3 uCutMid;",
          "uniform vec3 uCutBot;",
          "uniform vec3 uRapidColor;",
          "uniform vec3 uCollisionColor;",
          "varying float vDepth;",
          "varying float vAo;",
          "varying vec2 vAlert;",
        ].join("\n"))
        .replace("#include <color_fragment>", [
          "#include <color_fragment>",
          "{",
          "  float d = clamp(vDepth / max(1.0, uDepthScale), 0.0, 1.0);",
          "  vec3 cutCol = d <= 0.5 ? mix(uCutTop, uCutMid, d * 2.0) : mix(uCutMid, uCutBot, (d - 0.5) * 2.0);",
          "  cutCol *= clamp(vAo, 0.55, 1.15);",
          "  float cutMask = smoothstep(0.12, 0.35, vDepth);",
          "  float rimEdge = smoothstep(0.08, 0.25, vDepth) * (1.0 - smoothstep(0.45, 0.90, vDepth));",
          "  cutCol = mix(cutCol, cutCol * 0.72, rimEdge * 0.65);",
          "  if (uContours > 0.5 && vDepth > 0.25) {",
          "    float fw = max(fwidth(vDepth), 0.04);",
          "    float gMin = abs(fract(vDepth / uMinorStep - 0.5) - 0.5) * uMinorStep / fw;",
          "    float gMaj = abs(fract(vDepth / uMajorStep - 0.5) - 0.5) * uMajorStep / fw;",
          "    float lMin = 1.0 - smoothstep(0.6, 1.4, gMin);",
          "    float lMaj = 1.0 - smoothstep(0.7, 1.6, gMaj);",
          "    cutCol = mix(cutCol, cutCol * 0.58, lMin * 0.30);",
          "    cutCol = mix(cutCol, cutCol * 0.35, lMaj * 0.55);",
          "  }",
          "  vec3 baseCol = mix(uFoamColor, cutCol, cutMask);",
          "  baseCol = mix(baseCol, uRapidColor, step(0.5, vAlert.x));",
          "  baseCol = mix(baseCol, uCollisionColor, step(0.5, vAlert.y));",
          "  diffuseColor.rgb *= baseCol;",
          "}",
        ].join("\n"));
    };

    const sidesMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.62,
      metalness: 0.02,
      transparent: xray,
      opacity: xray ? 0.52 : 1.0,
      depthWrite: !xray,
    });

    const total = nx * ny;
    const pos = new Float32Array(total * 3);
    const nrm = new Float32Array(total * 3);
    const aoAttr = new Float32Array(total);
    const alertAttr = new Float32Array(total * 2);
    for (let iy = 0; iy < ny; iy++) {
      const y = ys[iy];
      const row = iy * nx;
      for (let ix = 0; ix < nx; ix++) {
        const idx = row + ix;
        const o = idx * 3;
        pos[o] = xs[ix];
        pos[o + 1] = y;
        pos[o + 2] = heights[idx];
        const f = flags[idx];
        aoAttr[idx] = f & CELL_CUT ? cellAo(heights, xs, ys, nx, ny, ix, iy) : 1;
        alertAttr[idx * 2] = f & CELL_RAPID ? 1 : 0;
        alertAttr[idx * 2 + 1] = f & CELL_COLLISION ? 1 : 0;
      }
    }

    const indices = new Uint32Array((nx - 1) * (ny - 1) * 6);
    const topGeo = new THREE.BufferGeometry();
    topGeo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    topGeo.setAttribute("normal", new THREE.BufferAttribute(nrm, 3));
    topGeo.setAttribute("aAo", new THREE.BufferAttribute(aoAttr, 1));
    topGeo.setAttribute("aAlert", new THREE.BufferAttribute(alertAttr, 2));
    topGeo.setIndex(new THREE.BufferAttribute(indices, 1));
    topGeo.setDrawRange(0, cutRow * (nx - 1) * 6);
    const topMesh = new THREE.Mesh(topGeo, topMat);
    topMesh.castShadow = true;
    topMesh.receiveShadow = true;

    const maxSideVerts = ((nx - 1) * 2 + (ny - 1) * 2 + 1) * 6;
    const sidesGeo = new THREE.BufferGeometry();
    sidesGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(maxSideVerts * 3), 3));
    sidesGeo.setAttribute("normal", new THREE.BufferAttribute(new Float32Array(maxSideVerts * 3), 3));
    sidesGeo.setAttribute("color", new THREE.BufferAttribute(new Float32Array(maxSideVerts * 3), 3));
    const sidesMesh = new THREE.Mesh(sidesGeo, sidesMat);
    sidesMesh.castShadow = true;
    sidesMesh.receiveShadow = true;

    const outlineGeo = new THREE.EdgesGeometry(new THREE.BoxGeometry(sx, sy, sz));
    const outlineMat = new THREE.LineBasicMaterial({
      color: currentDark ? 0x6b7280 : 0x9aa0a6,
      transparent: true,
      opacity: 0.25,
    });
    const outline = new THREE.LineSegments(outlineGeo, outlineMat);
    outline.position.set(sx / 2, sy / 2, sz / 2);

    stockGroup.add(topMesh, sidesMesh, outline);
    stockGroup.updateMatrixWorld(true);
    const stockCenterWorld = new THREE.Vector3(sx / 2, sy / 2, sz / 2).applyMatrix4(stockGroup.matrixWorld);
    sun.target.position.copy(stockCenterWorld);
    sun.target.updateMatrixWorld();
    sun.position.copy(stockCenterWorld).add(new THREE.Vector3(1600, -900, 1350));
    const half = Math.max(sx, sy, sz) * 0.9;
    sun.shadow.camera.left = -half;
    sun.shadow.camera.right = half;
    sun.shadow.camera.top = half;
    sun.shadow.camera.bottom = -half;
    sun.shadow.camera.near = 200;
    sun.shadow.camera.far = 5000;
    sun.shadow.camera.updateProjectionMatrix();

    stockState = {
      sim: stockSim, topGeo, topMesh, sidesGeo, sidesMesh, outline,
      topMat, sidesMat, uniforms, xray, section, contours, cutRow,
    };
    updateTopIndices(stockState, 0, nx - 1, 0, ny - 1);
    topGeo.index.needsUpdate = true;
    updateTopNormals(stockState, 0, nx - 1, 0, ny - 1);
    topGeo.attributes.normal.needsUpdate = true;
    rebuildSides(stockState);
    applyOptions();
    requestRender();
  }

  function updateStock(dirty) {
    if (!stockState || !dirty) return;
    const { sim, topGeo, cutRow } = stockState;
    const { nx, ny, xs, ys, heights, flags } = sim;
    const ix0 = Math.max(0, dirty.ix0);
    const ix1 = Math.min(nx - 1, dirty.ix1);
    const iy0 = Math.max(0, dirty.iy0);
    const iy1 = Math.min(ny - 1, dirty.iy1);
    if (ix0 > ix1 || iy0 > iy1) return;

    const pos = topGeo.attributes.position.array;
    const aoArr = topGeo.attributes.aAo.array;
    const alertArr = topGeo.attributes.aAlert.array;
    for (let iy = iy0; iy <= iy1; iy++) {
      const row = iy * nx;
      for (let ix = ix0; ix <= ix1; ix++) {
        const idx = row + ix;
        pos[idx * 3 + 2] = heights[idx];
      }
    }

    const cX0 = Math.max(0, ix0 - 2);
    const cX1 = Math.min(nx - 1, ix1 + 2);
    const cY0 = Math.max(0, iy0 - 2);
    const cY1 = Math.min(ny - 1, iy1 + 2);
    for (let iy = cY0; iy <= cY1; iy++) {
      const row = iy * nx;
      for (let ix = cX0; ix <= cX1; ix++) {
        const idx = row + ix;
        const f = flags[idx];
        aoArr[idx] = f & CELL_CUT ? cellAo(heights, xs, ys, nx, ny, ix, iy) : 1;
        alertArr[idx * 2] = f & CELL_RAPID ? 1 : 0;
        alertArr[idx * 2 + 1] = f & CELL_COLLISION ? 1 : 0;
      }
    }

    updateTopIndices(stockState, ix0, ix1, iy0, iy1);
    updateTopNormals(stockState, ix0, ix1, iy0, iy1);
    topGeo.attributes.position.needsUpdate = true;
    topGeo.attributes.normal.needsUpdate = true;
    topGeo.attributes.aAo.needsUpdate = true;
    topGeo.attributes.aAlert.needsUpdate = true;
    topGeo.index.needsUpdate = true;

    if (ix0 === 0 || ix1 === nx - 1 || iy0 === 0 || (iy0 <= cutRow && iy1 >= cutRow)) {
      rebuildSides(stockState);
    }
    requestRender();
  }

  function setStockDisplay({ xray, section, contours } = {}) {
    if (!stockState) return;
    if (typeof xray === "boolean" && xray !== stockState.xray) {
      stockState.xray = xray;
      for (const m of [stockState.topMat, stockState.sidesMat]) {
        m.transparent = xray;
        m.opacity = xray ? 0.52 : 1.0;
        m.depthWrite = !xray;
        m.needsUpdate = true;
      }
    }
    if (typeof contours === "boolean" && contours !== stockState.contours) {
      stockState.contours = contours;
      stockState.uniforms.uContours.value = contours ? 1.0 : 0.0;
    }
    if (typeof section === "number") {
      stockState.section = section;
      const { sy, ny, nx, yAxis } = stockState.sim;
      const nextRow = Math.min(ny - 1, Math.max(1, yAxis.toNearest(section * sy)));
      if (nextRow !== stockState.cutRow) {
        stockState.cutRow = nextRow;
        stockState.topGeo.setDrawRange(0, nextRow * (nx - 1) * 6);
        rebuildSides(stockState);
      }
    }
    requestRender();
  }

  function setCutter(spec) {
    cutterSpec = spec ? { ...spec } : null;
    toolKey = null;
  }

  function applyOptions() {
    robot.root.visible = options.robot;
    toolGroup.visible = options.robot;
    stockGroup.visible = options.stock;
    if (pathLine) pathLine.visible = options.path;
    if (traceLine) traceLine.visible = options.trace;
    if (targetsGroup) targetsGroup.visible = options.targets;
    if (labelsGroup) labelsGroup.visible = options.labels;
    requestRender();
  }

  function setOptions(next) {
    Object.assign(options, next);
    applyOptions();
  }

  function setTool(tool) {
    const cutterAxis = cutterSpec?.cutterAxis || "+Z";
    const specKey = cutterSpec
      ? `${cutterSpec.cutterType}|${cutterAxis}|${cutterSpec.cutterRadius}|${cutterSpec.fluteLength}|${cutterSpec.spindleRadius}|${cutterSpec.spindleLength}`
      : "plain";
    const key = tool ? `${tool.name}|${tool.tframe.p.join(",")}|${tool.tframe.q.join(",")}|${specKey}` : "none";
    if (key === toolKey) return;
    toolKey = key;
    toolGroup.traverse((o) => { o.geometry?.dispose?.(); o.material?.dispose?.(); });
    toolGroup.clear();
    if (!tool) return;
    const p = tool.tframe.p;
    const totalDist = Math.hypot(...p);
    if (totalDist > 1 && cutterSpec) {
      const pTcp = new THREE.Vector3(...p);
      const qTcp = toQuat(tool.tframe.q);
      const shaftDir = new THREE.Vector3(...cutterAxisUpLocal(cutterAxis)).applyQuaternion(qTcp).normalize();
      const alignQ = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), shaftDir);

      const R = Math.max(0.5, cutterSpec.cutterRadius || 6);
      const spindleR = Math.max(0, cutterSpec.spindleRadius || 0);
      const spindleLen = Math.max(10, cutterSpec.spindleLength || 120);
      const isSideMount = Math.abs(shaftDir.z) < 0.5 && Math.hypot(pTcp.x, pTcp.y) > 30;

      const cutterMat = new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.28, metalness: 0.18 });
      const colletMat = new THREE.MeshStandardMaterial({ color: 0x6b7585, roughness: 0.36, metalness: 0.22 });
      const spindleMat = new THREE.MeshStandardMaterial({ color: 0x4b5563, roughness: 0.42, metalness: 0.15 });

      const addSpan = (r, s0, s1, mat, offset = null) => {
        const len = s1 - s0;
        if (len <= 0.5) return;
        const m = cyl(r, len, "y", mat);
        m.position.copy(pTcp).addScaledVector(shaftDir, (s0 + s1) / 2);
        if (offset) m.position.add(offset);
        m.quaternion.copy(alignQ);
        toolGroup.add(m);
      };

      const addCutterMesh = (fluteLen) => {
        if (cutterSpec.cutterType === "ball") {
          const ball = new THREE.Mesh(new THREE.SphereGeometry(R, 20, 14), cutterMat);
          ball.position.copy(pTcp).addScaledVector(shaftDir, R);
          toolGroup.add(ball);
          addSpan(R, R, fluteLen, cutterMat);
        } else {
          addSpan(R, 0, fluteLen, cutterMat);
        }
      };

      if (isSideMount) {
        const fluteLen = Math.max(R, cutterSpec.fluteLength || 50);
        const uOut = new THREE.Vector3(0, 0, 1);
        const uUp = shaftDir.clone().addScaledVector(uOut, -shaftDir.dot(uOut)).normalize();
        const uSide = new THREE.Vector3().crossVectors(uUp, uOut).normalize();
        const frameQ = new THREE.Quaternion().setFromRotationMatrix(
          new THREE.Matrix4().makeBasis(uSide, uUp, uOut)
        );

        const housingMat = new THREE.MeshStandardMaterial({ color: 0xbac3cf, roughness: 0.38, metalness: 0.18 });
        const ftsMat = new THREE.MeshStandardMaterial({ color: 0x9aa4b2, roughness: 0.35, metalness: 0.22 });

        const zSpindle = Math.max(80, pTcp.z);
        const ftsH = Math.min(57, Math.max(20, zSpindle - 65));
        const housingH = Math.max(60, (zSpindle + 59) - ftsH);

        // 1. FTS cylinder on robot flange + side connector box
        toolGroup.add(cyl(50, ftsH, "z", ftsMat, [0, 0, ftsH / 2]));
        const ftsConn = box(33, 50, 33, [0, 0, 0], ftsMat);
        ftsConn.position.copy(uSide).multiplyScalar(59.5).addScaledVector(uOut, ftsH - 16.5);
        ftsConn.quaternion.copy(frameQ);
        toolGroup.add(ftsConn);

        // 2. Machined spindle clamp housing
        const housingBottom = pTcp.clone().addScaledVector(shaftDir, fluteLen + 30);
        const housing = box(100, 183, housingH, [0, 0, 0], housingMat);
        housing.position.copy(uSide).multiplyScalar(pTcp.dot(uSide))
          .addScaledVector(uUp, housingBottom.dot(uUp) + 183 / 2)
          .addScaledVector(uOut, ftsH + housingH / 2);
        housing.quaternion.copy(frameQ);
        toolGroup.add(housing);

        // 3. Spindle motor cylinder + rear cable plug
        const motorR = spindleR > 0 ? spindleR : 40;
        addSpan(motorR, fluteLen + 213, fluteLen + 363, spindleMat);
        const plugOff = uSide.clone().multiplyScalar(-15).addScaledVector(uOut, -15);
        addSpan(12.5, fluteLen + 363, fluteLen + 413, colletMat, plugOff);

        // 4. ER collet nose + 5. End mill cutter
        addSpan(15, fluteLen, fluteLen + 30, colletMat);
        addCutterMesh(fluteLen);
      } else {
        const fluteLen = Math.min(Math.max(R, cutterSpec.fluteLength || 50), totalDist);
        addCutterMesh(fluteLen);

        const colletEnd = Math.min(totalDist, fluteLen + 16);
        const colletR = Math.max(R + 3, Math.min(spindleR > 0 ? spindleR * 0.62 : R * 2.2 + 4, R * 2.2 + 4));
        addSpan(colletR, fluteLen, colletEnd, colletMat);

        let backS = colletEnd;
        if (spindleR > 0 && totalDist > fluteLen + 16) {
          const spStart = fluteLen + 14;
          const spEnd = Math.min(totalDist, spStart + spindleLen);
          addSpan(spindleR, spStart, spEnd, spindleMat);
          backS = spEnd;
        }

        const backPt = pTcp.clone().addScaledVector(shaftDir, backS);
        const neckLen = backPt.length();
        if (neckLen > 1) {
          const neck = cyl(Math.min(20, Math.max(8, spindleR * 0.45)), neckLen, "y", colletMat);
          neck.position.copy(backPt).multiplyScalar(0.5);
          neck.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), backPt.clone().normalize());
          toolGroup.add(neck);
        }
      }
      const tcp = triad(45);
      applyPose(tcp, tool.tframe);
      toolGroup.add(tcp);
    } else {
      if (totalDist > 1) {
        const geo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0), new THREE.Vector3(...p)]);
        toolGroup.add(new THREE.Line(geo, new THREE.LineBasicMaterial({ color: 0x5f6368 })));
        const body = cyl(14, totalDist, "y", new THREE.MeshStandardMaterial({ color: 0x80868b, roughness: 0.4 }));
        body.position.set(p[0] / 2, p[1] / 2, p[2] / 2);
        body.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), new THREE.Vector3(...p).normalize());
        toolGroup.add(body);
      }
      const tcp = triad(90);
      applyPose(tcp, tool.tframe);
      toolGroup.add(tcp);
    }
    toolGroup.traverse((o) => { if (o.isMesh) o.castShadow = true; });
  }

  /** state: { joints, tool, traceCount } */
  function setState({ joints, tool, traceCount }) {
    robot.setJoints(joints);
    setTool(tool);
    applyPose(toolGroup, fkFrames(model, joints).tool0);
    if (traceGeo) traceGeo.instanceCount = Math.min(traceSegments, Math.max(0, traceCount - 1));
    requestRender();
  }

  function focusBox(includeRobot) {
    const bb = new THREE.Box3();
    if (pathBox) bb.union(pathBox);
    if (stockState && options.stock) bb.union(new THREE.Box3().setFromObject(stockGroup));
    if (includeRobot || bb.isEmpty()) bb.union(new THREE.Box3().setFromObject(robot.root));
    return bb;
  }

  function placeCamera(bb, dir) {
    const center = bb.getCenter(new THREE.Vector3());
    const size = Math.max(200, bb.getSize(new THREE.Vector3()).length());
    const dist = (size / 2) / Math.tan((camera.fov * Math.PI) / 360) * 1.15;
    controls.target.copy(center);
    camera.position.copy(center).addScaledVector(dir.clone().normalize(), dist);
    camera.lookAt(center);
    controls.update();
    requestRender();
  }

  /** Fit path + robot keeping the current viewing direction. */
  function fit() {
    placeCamera(focusBox(true), camera.position.clone().sub(controls.target));
  }

  /** Preset views framing the programmed path. */
  function setView(name) {
    const dirs = {
      iso: new THREE.Vector3(1, -1, 0.8),
      top: new THREE.Vector3(0, -0.002, 1), // OrbitControls needs Z-up, so not exactly vertical
      front: new THREE.Vector3(1, 0, 0.0001),
      side: new THREE.Vector3(0, -1, 0.0001),
    };
    placeCamera(focusBox(name === "iso"), dirs[name] || dirs.iso);
  }

  function setTraceColor(color) {
    traceMat.color.set(color);
    requestRender();
  }

  function setTheme(dark) {
    currentDark = Boolean(dark);
    scene.background = new THREE.Color(dark ? 0x15191e : 0xf3f6fa);
    if (grid) {
      scene.remove(grid);
      grid.geometry.dispose();
      grid.material.dispose();
    }
    grid = new THREE.GridHelper(4000, 40, dark ? 0x4b5563 : 0xaab4c3, dark ? 0x2b333c : 0xd7dde8);
    grid.rotation.x = Math.PI / 2;
    scene.add(grid);
    if (stockState) {
      const { uniforms, outline } = stockState;
      uniforms.uFoamColor.value.setHex(dark ? 0xd0ccc3 : 0xf4f1ea);
      outline.material.color.setHex(dark ? 0x6b7280 : 0x9aa0a6);
      rebuildSides(stockState);
    }
    requestRender();
  }

  function dispose() {
    ro.disconnect();
    clearOverlay();
    clearStock();
    controls.dispose();
    traceMat.dispose();
    renderer.dispose();
    renderer.domElement.remove();
    labelRenderer.domElement.remove();
  }

  setTheme(false);
  robot.setJoints([0, 0, 0, 0, 30, 0]);
  return {
    setResult, setState, setStock, updateStock, setStockDisplay, setCutter,
    fit, setView, setOptions, setTraceColor, setTheme, dispose, requestRender,
  };
}
