/**
 * three.js heightfield stock block renderer with custom depth-contour shader,
 * ambient occlusion, rapid/collision alert highlighting, cutaway, and x-ray.
 */

import * as THREE from "three";
import { CELL_COLLISION, CELL_CUT, CELL_RAPID, CELL_UNCUT } from "./stock.js";
import { applyPose } from "./robotMesh.js";

const srgbToLin = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));

function cellAo(heights, xs, ys, nx, ny, ix, iy) {
  const x0 = Math.max(0, ix - 2), x1 = Math.min(nx - 1, ix + 2);
  const y0 = Math.max(0, iy - 2), y1 = Math.min(ny - 1, iy + 2);
  const row = iy * nx;
  const dxL = xs[ix] - xs[x0], dxR = xs[x1] - xs[ix], dyL = ys[iy] - ys[y0], dyR = ys[y1] - ys[iy];
  const hx = (dxL + dxR) > 1e-6 ? (heights[row + x0] * dxR + heights[row + x1] * dxL) / (dxL + dxR) : heights[row + ix];
  const hy = (dyL + dyR) > 1e-6 ? (heights[y0 * nx + ix] * dyR + heights[y1 * nx + ix] * dyL) / (dyL + dyR) : heights[row + ix];
  const curv = heights[row + ix] - 0.5 * (hx + hy);
  return Math.min(1.12, Math.max(0.62, 1 + (curv < 0 ? curv * 0.06 : curv * 0.025)));
}

function cellColorLin(h, sz, flag, dark, depthScale) {
  let r, g, b;
  if (flag & CELL_COLLISION) { r = 0.90; g = 0.22; b = 0.21; }
  else if (flag & CELL_RAPID) { r = 0.96; g = 0.49; b = 0.00; }
  else if (flag & CELL_CUT) {
    const d = Math.min(1, Math.max(0, (sz - h) / Math.max(1, depthScale)));
    const t = d <= 0.5 ? d * 2 : (d - 0.5) * 2;
    const [a0, a1, a2] = d <= 0.5 ? [0.733, 0.886, 0.969] : [0.392, 0.690, 0.878];
    const [b0, b1, b2] = d <= 0.5 ? [0.392, 0.690, 0.878] : [0.157, 0.435, 0.690];
    r = a0 + (b0 - a0) * t; g = a1 + (b1 - a1) * t; b = a2 + (b2 - a2) * t;
  } else if (dark) { r = 0.816; g = 0.800; b = 0.765; }
  else { r = 0.957; g = 0.945; b = 0.918; }
  return [srgbToLin(r), srgbToLin(g), srgbToLin(b)];
}

export function createStockMeshController(stockGroup, sun, requestRender) {
  let state = null;
  let currentDark = false;

  function updateCellAttrs(st, ix0, ix1, iy0, iy1) {
    const { nx, ny, xs, ys, heights, flags } = st.sim;
    const aoArr = st.topGeo.attributes.aAo.array, alertArr = st.topGeo.attributes.aAlert.array;
    for (let iy = Math.max(0, iy0); iy <= Math.min(ny - 1, iy1); iy++) {
      const row = iy * nx;
      for (let ix = Math.max(0, ix0); ix <= Math.min(nx - 1, ix1); ix++) {
        const idx = row + ix, f = flags[idx];
        aoArr[idx] = f & CELL_CUT ? cellAo(heights, xs, ys, nx, ny, ix, iy) : 1;
        alertArr[idx * 2] = f & CELL_RAPID ? 1 : 0;
        alertArr[idx * 2 + 1] = f & CELL_COLLISION ? 1 : 0;
      }
    }
  }

  function updateTopGeometry(st, ix0, ix1, iy0, iy1) {
    const { nx, ny, xs, ys, heights, flags } = st.sim;
    const indices = st.topGeo.index.array, nrm = st.topGeo.attributes.normal.array, quadsX = nx - 1;
    for (let iy = Math.max(0, iy0 - 1); iy <= Math.min(ny - 2, iy1); iy++) {
      const row = iy * nx, qRow = iy * quadsX;
      for (let ix = Math.max(0, ix0 - 1); ix <= Math.min(nx - 2, ix1); ix++) {
        const a = row + ix, b = a + 1, c = a + nx + 1, d = a + nx, ptr = (qRow + ix) * 6;
        if (Math.abs(heights[a] - heights[c]) <= Math.abs(heights[b] - heights[d])) {
          indices[ptr] = a; indices[ptr + 1] = b; indices[ptr + 2] = c;
          indices[ptr + 3] = a; indices[ptr + 4] = c; indices[ptr + 5] = d;
        } else {
          indices[ptr] = a; indices[ptr + 1] = b; indices[ptr + 2] = d;
          indices[ptr + 3] = b; indices[ptr + 4] = c; indices[ptr + 5] = d;
        }
      }
    }
    for (let iy = Math.max(0, iy0 - 1); iy <= Math.min(ny - 1, iy1 + 1); iy++) {
      const yPrev = Math.max(0, iy - 1), yNext = Math.min(ny - 1, iy + 1);
      const dySpan = ys[yNext] - ys[yPrev] || 1, row = iy * nx;
      for (let ix = Math.max(0, ix0 - 1); ix <= Math.min(nx - 1, ix1 + 1); ix++) {
        const idx = row + ix, o = idx * 3;
        if (flags[idx] === CELL_UNCUT) { nrm[o] = 0; nrm[o + 1] = 0; nrm[o + 2] = 1; continue; }
        const xPrev = Math.max(0, ix - 1), xNext = Math.min(nx - 1, ix + 1);
        const dhdx = (heights[row + xNext] - heights[row + xPrev]) / (xs[xNext] - xs[xPrev] || 1);
        const dhdy = (heights[yNext * nx + ix] - heights[yPrev * nx + ix]) / dySpan;
        const invL = 1 / Math.hypot(-dhdx, -dhdy, 1);
        nrm[o] = -dhdx * invL; nrm[o + 1] = -dhdy * invL; nrm[o + 2] = invL;
      }
    }
  }

  function rebuildSides(st) {
    const { sx, sz, nx, ny, xs, ys, heights, flags, depthScale } = st.sim;
    const cutRow = st.cutRow, dark = currentDark, yBack = ys[cutRow];
    const pos = st.sidesGeo.attributes.position.array;
    const nrm = st.sidesGeo.attributes.normal.array;
    const col = st.sidesGeo.attributes.color.array;
    const capC = dark ? [0.72, 0.67, 0.58].map(srgbToLin) : [0.88, 0.82, 0.70].map(srgbToLin);
    const foamC = cellColorLin(sz, sz, CELL_UNCUT, dark, depthScale);
    let v = 0;

    const pushV = (x, y, z, nxv, nyv, nzv, c) => {
      const o = v++ * 3;
      pos[o] = x; pos[o + 1] = y; pos[o + 2] = z;
      nrm[o] = nxv; nrm[o + 1] = nyv; nrm[o + 2] = nzv;
      col[o] = c[0]; col[o + 1] = c[1]; col[o + 2] = c[2];
    };
    const pushQuad = (a, b, cPt, d, nVec, c0, c1) => {
      pushV(...a, ...nVec, c0); pushV(...b, ...nVec, c1); pushV(...cPt, ...nVec, c1);
      pushV(...a, ...nVec, c0); pushV(...cPt, ...nVec, c1); pushV(...d, ...nVec, c0);
    };
    const addWall = (count, ptAt, idxAt, nVec, flatCol = null) => {
      for (let i = 0; i < count; i++) {
        const i0 = idxAt(i), i1 = idxAt(i + 1), [x0, y0] = ptAt(i), [x1, y1] = ptAt(i + 1);
        const c0 = flatCol || cellColorLin(heights[i0], sz, flags[i0], dark, depthScale);
        const c1 = flatCol || cellColorLin(heights[i1], sz, flags[i1], dark, depthScale);
        pushQuad([x0, y0, 0], [x1, y1, 0], [x1, y1, heights[i1]], [x0, y0, heights[i0]], nVec, c0, c1);
      }
    };

    addWall(nx - 1, (i) => [xs[i], 0], (i) => i, [0, -1, 0]);
    addWall(nx - 1, (i) => [xs[nx - 1 - i], yBack], (i) => cutRow * nx + (nx - 1 - i), [0, 1, 0], cutRow < ny - 1 ? capC : null);
    addWall(cutRow, (i) => [0, ys[cutRow - i]], (i) => (cutRow - i) * nx, [-1, 0, 0]);
    addWall(cutRow, (i) => [sx, ys[i]], (i) => i * nx + (nx - 1), [1, 0, 0]);
    pushQuad([0, 0, 0], [0, yBack, 0], [sx, yBack, 0], [sx, 0, 0], [0, 0, -1], foamC, foamC);

    st.sidesGeo.setDrawRange(0, v);
    st.sidesGeo.attributes.position.needsUpdate = st.sidesGeo.attributes.normal.needsUpdate = st.sidesGeo.attributes.color.needsUpdate = true;
  }

  function clear() {
    stockGroup.traverse((o) => { o.geometry?.dispose?.(); o.material?.dispose?.(); });
    stockGroup.clear();
    state = null;
  }

  function setStock(stockSim, displayOpts = {}) {
    clear();
    if (!stockSim) { requestRender(); return; }
    applyPose(stockGroup, stockSim.config.frame);
    const { sx, sy, sz, nx, ny, xs, ys, heights, depthScale } = stockSim;
    const xray = Boolean(displayOpts.xray);
    const section = typeof displayOpts.section === "number" ? displayOpts.section : 1;
    const contours = displayOpts.contours !== false;
    const cutRow = Math.min(ny - 1, Math.max(1, stockSim.yAxis.toNearest(section * sy)));
    const minorStep = depthScale <= 65 ? 5 : depthScale <= 160 ? 10 : 20;

    const uniforms = {
      uStockZ: { value: sz }, uDepthScale: { value: depthScale },
      uMinorStep: { value: minorStep }, uMajorStep: { value: minorStep * 4 },
      uContours: { value: contours ? 1.0 : 0.0 },
      uFoamColor: { value: new THREE.Color(currentDark ? 0xd0ccc3 : 0xf4f1ea) },
      uCutTop: { value: new THREE.Color(0xbbe2f7) }, uCutMid: { value: new THREE.Color(0x64b0e0) }, uCutBot: { value: new THREE.Color(0x286fb0) },
      uRapidColor: { value: new THREE.Color(0xf57c00) }, uCollisionColor: { value: new THREE.Color(0xe53935) },
    };

    const topMat = new THREE.MeshStandardMaterial({
      roughness: 0.48, metalness: 0.04, shadowSide: THREE.DoubleSide,
      transparent: xray, opacity: xray ? 0.52 : 1.0, depthWrite: !xray,
    });
    topMat.customProgramCacheKey = () => "stock-heightfield-v1";
    topMat.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, uniforms);
      shader.vertexShader = shader.vertexShader
        .replace("#include <common>", "#include <common>\nattribute float aAo;\nattribute vec2 aAlert;\nuniform float uStockZ;\nvarying float vDepth;\nvarying float vAo;\nvarying vec2 vAlert;")
        .replace("#include <begin_vertex>", "#include <begin_vertex>\nvDepth = uStockZ - position.z;\nvAo = aAo;\nvAlert = aAlert;");
      shader.fragmentShader = shader.fragmentShader
        .replace("#include <common>", "#include <common>\nuniform float uDepthScale, uMinorStep, uMajorStep, uContours;\nuniform vec3 uFoamColor, uCutTop, uCutMid, uCutBot, uRapidColor, uCollisionColor;\nvarying float vDepth, vAo;\nvarying vec2 vAlert;")
        .replace("#include <color_fragment>", `#include <color_fragment>
{
  float d = clamp(vDepth / max(1.0, uDepthScale), 0.0, 1.0);
  vec3 cutCol = (d <= 0.5 ? mix(uCutTop, uCutMid, d * 2.0) : mix(uCutMid, uCutBot, (d - 0.5) * 2.0)) * clamp(vAo, 0.55, 1.15);
  float cutMask = smoothstep(0.12, 0.35, vDepth);
  float rimEdge = smoothstep(0.08, 0.25, vDepth) * (1.0 - smoothstep(0.45, 0.90, vDepth));
  cutCol = mix(cutCol, cutCol * 0.72, rimEdge * 0.65);
  if (uContours > 0.5 && vDepth > 0.25) {
    float fw = max(fwidth(vDepth), 0.04);
    float lMin = 1.0 - smoothstep(0.6, 1.4, abs(fract(vDepth / uMinorStep - 0.5) - 0.5) * uMinorStep / fw);
    float lMaj = 1.0 - smoothstep(0.7, 1.6, abs(fract(vDepth / uMajorStep - 0.5) - 0.5) * uMajorStep / fw);
    cutCol = mix(mix(cutCol, cutCol * 0.58, lMin * 0.30), cutCol * 0.35, lMaj * 0.55);
  }
  vec3 baseCol = mix(uFoamColor, cutCol, cutMask);
  baseCol = mix(baseCol, uRapidColor, step(0.5, vAlert.x));
  baseCol = mix(baseCol, uCollisionColor, step(0.5, vAlert.y));
  diffuseColor.rgb *= baseCol;
}`);
    };

    const sidesMat = new THREE.MeshStandardMaterial({
      vertexColors: true, roughness: 0.62, metalness: 0.02,
      transparent: xray, opacity: xray ? 0.52 : 1.0, depthWrite: !xray,
    });

    const total = nx * ny, pos = new Float32Array(total * 3);
    for (let iy = 0; iy < ny; iy++) {
      const y = ys[iy], row = iy * nx;
      for (let ix = 0; ix < nx; ix++) { const o = (row + ix) * 3; pos[o] = xs[ix]; pos[o + 1] = y; pos[o + 2] = heights[row + ix]; }
    }

    const topGeo = new THREE.BufferGeometry();
    topGeo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    topGeo.setAttribute("normal", new THREE.BufferAttribute(new Float32Array(total * 3), 3));
    topGeo.setAttribute("aAo", new THREE.BufferAttribute(new Float32Array(total), 1));
    topGeo.setAttribute("aAlert", new THREE.BufferAttribute(new Float32Array(total * 2), 2));
    topGeo.setIndex(new THREE.BufferAttribute(new Uint32Array((nx - 1) * (ny - 1) * 6), 1));
    topGeo.setDrawRange(0, cutRow * (nx - 1) * 6);
    const topMesh = new THREE.Mesh(topGeo, topMat);
    topMesh.castShadow = topMesh.receiveShadow = true;

    const maxSideVerts = ((nx - 1) * 2 + (ny - 1) * 2 + 1) * 6;
    const sidesGeo = new THREE.BufferGeometry();
    for (const attr of ["position", "normal", "color"]) sidesGeo.setAttribute(attr, new THREE.BufferAttribute(new Float32Array(maxSideVerts * 3), 3));
    const sidesMesh = new THREE.Mesh(sidesGeo, sidesMat);
    sidesMesh.castShadow = sidesMesh.receiveShadow = true;

    const outline = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(sx, sy, sz)),
      new THREE.LineBasicMaterial({ color: currentDark ? 0x6b7280 : 0x9aa0a6, transparent: true, opacity: 0.25 })
    );
    outline.position.set(sx / 2, sy / 2, sz / 2);

    stockGroup.add(topMesh, sidesMesh, outline);
    stockGroup.updateMatrixWorld(true);
    const centerW = new THREE.Vector3(sx / 2, sy / 2, sz / 2).applyMatrix4(stockGroup.matrixWorld);
    sun.target.position.copy(centerW); sun.target.updateMatrixWorld();
    sun.position.copy(centerW).add(new THREE.Vector3(1600, -900, 1350));
    const half = Math.max(sx, sy, sz) * 0.9;
    Object.assign(sun.shadow.camera, { left: -half, right: half, top: half, bottom: -half, near: 200, far: 5000 });
    sun.shadow.camera.updateProjectionMatrix();

    state = { sim: stockSim, topGeo, sidesGeo, outline, topMat, sidesMat, uniforms, xray, section, contours, cutRow };
    updateCellAttrs(state, 0, nx - 1, 0, ny - 1);
    updateTopGeometry(state, 0, nx - 1, 0, ny - 1);
    topGeo.index.needsUpdate = topGeo.attributes.normal.needsUpdate = topGeo.attributes.aAo.needsUpdate = topGeo.attributes.aAlert.needsUpdate = true;
    rebuildSides(state);
    requestRender();
  }

  function updateStock(dirty) {
    if (!state || !dirty) return;
    const { sim, topGeo, cutRow } = state, { nx, ny, heights } = sim;
    const ix0 = Math.max(0, dirty.ix0), ix1 = Math.min(nx - 1, dirty.ix1);
    const iy0 = Math.max(0, dirty.iy0), iy1 = Math.min(ny - 1, dirty.iy1);
    if (ix0 > ix1 || iy0 > iy1) return;
    const pos = topGeo.attributes.position.array;
    for (let iy = iy0; iy <= iy1; iy++) {
      const row = iy * nx;
      for (let ix = ix0; ix <= ix1; ix++) pos[(row + ix) * 3 + 2] = heights[row + ix];
    }
    updateCellAttrs(state, ix0 - 2, ix1 + 2, iy0 - 2, iy1 + 2);
    updateTopGeometry(state, ix0, ix1, iy0, iy1);
    topGeo.attributes.position.needsUpdate = topGeo.attributes.normal.needsUpdate = true;
    topGeo.attributes.aAo.needsUpdate = topGeo.attributes.aAlert.needsUpdate = topGeo.index.needsUpdate = true;
    if (ix0 === 0 || ix1 === nx - 1 || iy0 === 0 || (iy0 <= cutRow && iy1 >= cutRow)) rebuildSides(state);
    requestRender();
  }

  function setDisplay({ xray, section, contours } = {}) {
    if (!state) return;
    if (typeof xray === "boolean" && xray !== state.xray) {
      state.xray = xray;
      for (const m of [state.topMat, state.sidesMat]) Object.assign(m, { transparent: xray, opacity: xray ? 0.52 : 1.0, depthWrite: !xray, needsUpdate: true });
    }
    if (typeof contours === "boolean" && contours !== state.contours) {
      state.contours = contours;
      state.uniforms.uContours.value = contours ? 1.0 : 0.0;
    }
    if (typeof section === "number") {
      state.section = section;
      const { sy, ny, nx, yAxis } = state.sim;
      const nextRow = Math.min(ny - 1, Math.max(1, yAxis.toNearest(section * sy)));
      if (nextRow !== state.cutRow) {
        state.cutRow = nextRow;
        state.topGeo.setDrawRange(0, nextRow * (nx - 1) * 6);
        rebuildSides(state);
      }
    }
    requestRender();
  }

  function setTheme(dark) {
    currentDark = Boolean(dark);
    if (!state) return;
    state.uniforms.uFoamColor.value.setHex(currentDark ? 0xd0ccc3 : 0xf4f1ea);
    state.outline.material.color.setHex(currentDark ? 0x6b7280 : 0x9aa0a6);
    rebuildSides(state);
  }

  return { setStock, updateStock, setDisplay, setTheme, clear, hasStock: () => Boolean(state) };
}
