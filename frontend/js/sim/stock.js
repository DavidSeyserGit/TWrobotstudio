/**
 * Offline 2.5D/6-axis heightfield stock simulation (material removal).
 *
 * Pure ES module (no three.js dependency) so carving math, checkpoint seeking,
 * and collision checks stay testable in Node. Units are millimetres.
 */

import {
  IDENTITY_POSE, clamp, matFromQ, mmul, poseInv, poseMul,
  qconj, qrot, vadd, vcross, vdot, vnorm, vscale, vsub,
} from "./math.js";

export const CELL_UNCUT = 0;
export const CELL_CUT = 1;
export const CELL_RAPID = 2;
export const CELL_COLLISION = 4;

/** Unit vector in TCP frame pointing from cutter tip UP along the shaft. */
export function cutterAxisUpLocal(axis = "+Z") {
  switch (axis) {
    case "+X": return [-1, 0, 0];
    case "-X": return [1, 0, 0];
    case "+Y": return [0, -1, 0];
    case "-Y": return [0, 1, 0];
    case "-Z": return [0, 0, 1];
    case "+Z":
    default: return [0, 0, -1];
  }
}

/**
 * A work object taught with Z pointing DOWN (e.g. rot [0,0,1,0]) still has
 * X and Y along the block edges. Turn it 180 deg about its X axis so Z points
 * up again, moving the origin by sy along the old Y so the block still spans
 * [0..sx] x [0..sy] from the same physical corner. Z-up frames are unchanged.
 */
export function levelWobjFrame(frame, sy = 0) {
  const f = frame || IDENTITY_POSE;
  if (qrot(f.q, [0, 0, 1])[2] >= 0) return f;
  return poseMul(f, { p: [0, sy, 0], q: [0, 1, 0, 0] });
}

/**
 * Resolve world pose of the stock's local origin (0, 0, 0), where the block
 * spans [0..sx] x [0..sy] x [0..sz] (floor z = 0, top face z = sz).
 */
export function resolveStockFrame(wobjFrame, size, align = "bottom-corner", offset = [0, 0, 0]) {
  const [sx, sy, sz] = size;
  wobjFrame = levelWobjFrame(wobjFrame, sy);
  let shift;
  switch (align) {
    case "top-corner":
      shift = [0, 0, -sz];
      break;
    case "top-center":
      shift = [-sx / 2, -sy / 2, -sz];
      break;
    case "bottom-center":
      shift = [-sx / 2, -sy / 2, 0];
      break;
    case "bottom-corner":
    default:
      shift = [0, 0, 0];
      break;
  }
  const ox = Number(offset?.[0]) || 0;
  const oy = Number(offset?.[1]) || 0;
  const oz = Number(offset?.[2]) || 0;
  return poseMul(wobjFrame || IDENTITY_POSE, {
    p: [shift[0] + ox, shift[1] + oy, shift[2] + oz],
    q: [1, 0, 0, 0],
  });
}

function findWobj(wobjs, name) {
  const key = (name || "").toLowerCase();
  return wobjs.find((w) => w.name.toLowerCase() === key) || null;
}

/**
 * Build a 1D grid axis over [0, len] with `count` vertices. When the cutting
 * bounds cover less than 78% of `len`, concentrate ~82% of vertices uniformly
 * over [cutMin, cutMax] so small features stay razor-sharp.
 */
function buildAxis(len, count, cutMin, cutMax) {
  const coords = new Float32Array(count);
  const M = count - 1;
  let nL = 0;
  let nMid = M;
  let nR = 0;
  let xA = 0;
  let xB = len;

  if (cutMin < cutMax && (cutMax - cutMin) < 0.78 * len) {
    xA = cutMin <= 1 ? 0 : cutMin;
    xB = len - cutMax <= 1 ? len : cutMax;
    if (xA > 0 || xB < len) {
      nMid = Math.max(4, Math.round(M * 0.82));
      if (xA > 0 && xB < len) {
        nMid = Math.min(nMid, M - 4);
        const rem = M - nMid;
        const outerSpan = xA + (len - xB);
        nL = Math.max(2, Math.min(rem - 2, Math.round(rem * (xA / outerSpan))));
        nR = rem - nL;
      } else if (xA > 0) {
        nMid = Math.min(nMid, M - 2);
        nL = M - nMid;
      } else {
        nMid = Math.min(nMid, M - 2);
        nR = M - nMid;
      }
    }
  }

  for (let i = 0; i <= nL; i++) coords[i] = nL ? (xA * i) / nL : 0;
  for (let i = 1; i <= nMid; i++) coords[nL + i] = xA + ((xB - xA) * i) / nMid;
  for (let i = 1; i <= nR; i++) coords[nL + nMid + i] = xB + ((len - xB) * i) / nR;
  coords[0] = 0;
  coords[count - 1] = len;

  const weights = new Float32Array(count);
  weights[0] = (coords[1] - coords[0]) * 0.5;
  weights[count - 1] = (coords[count - 1] - coords[count - 2]) * 0.5;
  for (let i = 1; i < count - 1; i++) {
    weights[i] = (coords[i + 1] - coords[i - 1]) * 0.5;
  }

  const continuous = (v) => {
    if (nL === 0 && nR === 0) return (v / len) * M;
    if (nL > 0 && v < xA) return (v / xA) * nL;
    if (v <= xB || nR === 0) return nL + ((v - xA) / (xB - xA)) * nMid;
    return nL + nMid + ((v - xB) / (len - xB)) * nR;
  };

  return {
    coords,
    weights,
    denseStep: (xB - xA) / nMid,
    toFloor: (v) => (v <= 0 ? 0 : v >= len ? count - 1 : clamp(Math.floor(continuous(v)), 0, count - 1)),
    toCeil: (v) => (v <= 0 ? 0 : v >= len ? count - 1 : clamp(Math.ceil(continuous(v)), 0, count - 1)),
    toNearest: (v) => (v <= 0 ? 0 : v >= len ? count - 1 : clamp(Math.round(continuous(v)), 0, count - 1)),
  };
}

/** Auto-detect stock block and cutter parameters from simulation metadata/paths. */
export function detectStockConfig(result) {
  const wobjs = result?.meta?.wobjs?.length
    ? result.meta.wobjs
    : (result?.wobjs?.length ? result.wobjs : [{ name: "wobj0", frame: IDENTITY_POSE }]);
  const c = result?.meta?.constants || {};

  const num = (k) => (typeof c[k] === "number" && Number.isFinite(c[k]) ? c[k] : null);

  let cutterType = "flat";
  let cutterRadius = 6;
  if (num("ntoolr") > 0) {
    cutterRadius = num("ntoolr");
    cutterType = "flat";
  } else if (num("nballr") > 0) {
    cutterRadius = num("nballr");
    cutterType = "ball";
  } else if (num("ncutterr") > 0) {
    cutterRadius = num("ncutterr");
  } else if (num("ntooldia") > 0) {
    cutterRadius = num("ntooldia") / 2;
  } else if (num("ncutterdia") > 0) {
    cutterRadius = num("ncutterdia") / 2;
  }

  const fluteLength = Math.max(5, num("nstickout") || num("nflutelen") || 50);
  const spindleRadius = Math.max(0, num("nspindler") ?? (num("nspindledia") > 0 ? num("nspindledia") / 2 : 40));
  const spindleLength = 120;

  let size;
  let align;
  let offset = [0, 0, 0];
  let wobj = null;

  const bx = num("nblockx");
  const by = num("nblocky");
  const bz = num("nblockz");

  if (bx > 0 && by > 0 && bz > 0) {
    size = [bx, by, bz];
    wobj = findWobj(wobjs, "weps")
      || findWobj(wobjs, "wstock")
      || findWobj(wobjs, "wblock")
      || wobjs.find((w) => w.name !== "wobj0" && !/bowl|center/i.test(w.name))
      || wobjs.find((w) => w.name !== "wobj0")
      || wobjs[0];
    align = c.bcornerontop === true ? "top-corner" : "bottom-corner";
  } else {
    const segments = result?.segments || [];
    const samples = result?.samples || [];
    const hasRealTool = segments.some((s) => s.tool && s.tool.name !== "tool0" && Math.hypot(...s.tool.tframe.p) > 1);

    const wobjCounts = new Map();
    for (const seg of segments) {
      if (!seg.ok || (seg.kind !== "L" && seg.kind !== "C")) continue;
      if (hasRealTool && seg.tool?.name === "tool0") continue;
      const wn = seg.wobj?.name;
      if (wn && wn !== "wobj0") {
        wobjCounts.set(wn, (wobjCounts.get(wn) || 0) + (seg.endIdx - seg.startIdx + 1));
      }
    }
    if (wobjCounts.size) {
      let bestName = null;
      let bestCount = -1;
      for (const [wn, cnt] of wobjCounts) {
        if (cnt > bestCount) { bestCount = cnt; bestName = wn; }
      }
      wobj = findWobj(wobjs, bestName);
    }
    if (!wobj) {
      wobj = wobjs.find((w) => w.name !== "wobj0") || wobjs[0];
    }

    const flipped = levelWobjFrame(wobj.frame, 0) !== (wobj.frame || IDENTITY_POSE);
    const wInv = poseInv(levelWobjFrame(wobj.frame, 0));
    const R = matFromQ(wInv.q);
    const tp = wInv.p;
    let minX = Infinity, maxX = -Infinity;
    let minY = Infinity, maxY = -Infinity;
    let minZ = Infinity, maxZ = -Infinity;
    let count = 0;

    for (const seg of segments) {
      if (!seg.ok || (seg.kind !== "L" && seg.kind !== "C")) continue;
      if (hasRealTool && seg.tool?.name === "tool0") continue;
      for (let idx = seg.startIdx; idx <= seg.endIdx; idx++) {
        const s = samples[idx];
        if (!s) continue;
        const [x, y, z] = s.p;
        const lx = R[0][0] * x + R[0][1] * y + R[0][2] * z + tp[0];
        const ly = R[1][0] * x + R[1][1] * y + R[1][2] * z + tp[1];
        const lz = R[2][0] * x + R[2][1] * y + R[2][2] * z + tp[2];
        if (lx < minX) minX = lx;
        if (lx > maxX) maxX = lx;
        if (ly < minY) minY = ly;
        if (ly > maxY) maxY = ly;
        if (lz < minZ) minZ = lz;
        if (lz > maxZ) maxZ = lz;
        count++;
      }
    }

    if (count > 0 && Number.isFinite(minX)) {
      const padXY = Math.max(30, cutterRadius * 4);
      const padFloor = 20;
      const sx = Math.max(100, Math.ceil(((maxX - minX) + 2 * padXY) / 10) * 10);
      const sy = Math.max(100, Math.ceil(((maxY - minY) + 2 * padXY) / 10) * 10);
      const topZ = (minZ < 0 && wobj.name !== "wobj0") ? 0 : Math.ceil(maxZ / 10) * 10;
      const sz = Math.max(40, Math.ceil((topZ - minZ + padFloor) / 10) * 10);
      size = [sx, sy, sz];
      align = "bottom-corner";
      offset = [
        Math.floor((minX - padXY) / 10) * 10,
        Math.floor((minY - padXY) / 10) * 10,
        topZ - sz,
      ];
      // resolveStockFrame shifts a flipped frame by sy along its Y.
      if (flipped) offset[1] += sy;
    } else {
      size = [400, 400, 150];
      align = "top-center";
      offset = [0, 0, 0];
    }
  }

  const resolution = 360;
  return {
    wobjName: wobj.name,
    frame: resolveStockFrame(wobj.frame, size, align, offset),
    size,
    align,
    offset,
    cutterType,
    cutterAxis: "+Z",
    cutterRadius,
    fluteLength,
    spindleRadius,
    spindleLength,
    resolution,
    detected: true,
  };
}

/**
 * Build probe points in TCP-local coordinates covering the 90-deg side-mounted
 * Fraese_mit_FTS clamp housing, FTS cylinder + side connector, and robot wrist,
 * matching viewer.js's side-mount geometry. Returns Float32Array or null.
 */
function buildSideMountProbes(tool, config) {
  const pTcp = tool?.tframe?.p;
  const qTcp = tool?.tframe?.q;
  if (!pTcp || !qTcp) return null;

  const localUp = cutterAxisUpLocal(config.cutterAxis || "+Z");
  const shaftDir = vnorm(qrot(qTcp, localUp));
  if (Math.abs(shaftDir[2]) >= 0.5 || Math.hypot(pTcp[0], pTcp[1]) <= 30) {
    return null;
  }

  const uOut = [0, 0, 1];
  const uUp = vnorm(vsub(shaftDir, vscale(uOut, vdot(shaftDir, uOut))));
  const uSide = vnorm(vcross(uUp, uOut));
  const R = Math.max(0.25, config.cutterRadius || 6);
  const fluteLen = Math.max(R, config.fluteLength || 50);

  const zSpindle = Math.max(80, pTcp[2]);
  const ftsH = Math.min(57, Math.max(20, zSpindle - 65));
  const housingH = Math.max(60, (zSpindle + 59) - ftsH);
  const housingBottom = vadd(pTcp, vscale(shaftDir, fluteLen + 30));
  const pSide = vdot(pTcp, uSide);
  const hBotUp = vdot(housingBottom, uUp);

  const qInv = qconj(qTcp);
  const coords = [];
  const pushFlange = (pFlange) => {
    const pLocal = qrot(qInv, vsub(pFlange, pTcp));
    coords.push(pLocal[0], pLocal[1], pLocal[2]);
  };
  const housingPt = (ds, sUp, zOut) => vadd(
    vscale(uSide, pSide + ds),
    vadd(vscale(uUp, hBotUp + sUp), vscale(uOut, zOut))
  );

  // Clamp housing bottom face (3x3 over width & flange-out height) + mid/top outer corners.
  for (const ds of [-50, 0, 50]) {
    for (const zOut of [ftsH, zSpindle, ftsH + housingH]) {
      pushFlange(housingPt(ds, 0, zOut));
    }
  }
  for (const sUp of [90, 183]) {
    for (const ds of [-50, 50]) {
      for (const zOut of [ftsH, ftsH + housingH]) {
        pushFlange(housingPt(ds, sUp, zOut));
      }
    }
  }

  // FTS cylinder rings (R = 50) + side connector outer corners.
  for (const z of [0, ftsH]) {
    for (let k = 0; k < 6; k++) {
      const a = (k * Math.PI) / 3;
      pushFlange([50 * Math.cos(a), 50 * Math.sin(a), z]);
    }
  }
  for (const sUp of [-25, 25]) {
    for (const zOut of [ftsH - 33, ftsH]) {
      pushFlange(vadd(vscale(uSide, 76), vadd(vscale(uUp, sUp), vscale(uOut, zOut))));
    }
  }

  // Wrist body behind flange (R = 60).
  for (const z of [-85, -130]) {
    for (let k = 0; k < 6; k++) {
      const a = (k * Math.PI) / 3;
      pushFlange([60 * Math.cos(a), 60 * Math.sin(a), z]);
    }
  }

  return new Float32Array(coords);
}

export class StockSimulation {
  constructor(result, config) {
    this.config = {
      ...config,
      size: config.size.slice(0, 3),
      offset: (config.offset || [0, 0, 0]).slice(0, 3),
    };
    const [sx, sy, sz] = this.config.size;
    this.sx = Math.max(10, sx);
    this.sy = Math.max(10, sy);
    this.sz = Math.max(5, sz);

    const res = clamp(Math.round(config.resolution || 360), 40, 800);
    const cellSize = Math.max(this.sx, this.sy) / Math.max(20, res - 1);
    this.nx = Math.max(8, Math.round(this.sx / cellSize) + 1);
    this.ny = Math.max(8, Math.round(this.sy / cellSize) + 1);

    const samples = result?.samples || [];
    const segments = result?.segments || [];
    const n = samples.length;
    this.n = n;
    this.px = new Float32Array(n);
    this.py = new Float32Array(n);
    this.pz = new Float32Array(n);
    this.ax = new Float32Array(n);
    this.ay = new Float32Array(n);
    this.az = new Float32Array(n);
    this.segKind = new Uint8Array(n);

    const mountedSeg = segments.find((s) => s.tool && s.tool.name !== "tool0" && Math.hypot(...s.tool.tframe.p) > 1);
    const hasRealTool = Boolean(mountedSeg);
    const stockInv = poseInv(this.config.frame || IDENTITY_POSE);
    const R = matFromQ(stockInv.q);
    this.stockRot = R;
    this.samples = samples;
    this.headProbes = (this.config.spindleRadius || 0) > 0 && mountedSeg
      ? buildSideMountProbes(mountedSeg.tool, this.config)
      : null;
    const tp = stockInv.p;
    const localUp = cutterAxisUpLocal(this.config.cutterAxis || "+Z");

    let minCutZ = Infinity;
    let cutMinX = Infinity;
    let cutMaxX = -Infinity;
    let cutMinY = Infinity;
    let cutMaxY = -Infinity;
    for (let i = 0; i < n; i++) {
      const s = samples[i];
      const [wx, wy, wz] = s.p;
      const pxVal = R[0][0] * wx + R[0][1] * wy + R[0][2] * wz + tp[0];
      const pyVal = R[1][0] * wx + R[1][1] * wy + R[1][2] * wz + tp[1];
      const pzVal = R[2][0] * wx + R[2][1] * wy + R[2][2] * wz + tp[2];
      this.px[i] = pxVal;
      this.py[i] = pyVal;
      this.pz[i] = pzVal;

      const wa = s.q ? qrot(s.q, localUp) : (s.a || [0, 0, 1]);
      let lax = R[0][0] * wa[0] + R[0][1] * wa[1] + R[0][2] * wa[2];
      let lay = R[1][0] * wa[0] + R[1][1] * wa[1] + R[1][2] * wa[2];
      let laz = R[2][0] * wa[0] + R[2][1] * wa[1] + R[2][2] * wa[2];
      const alen = Math.hypot(lax, lay, laz) || 1;
      this.ax[i] = lax / alen;
      this.ay[i] = lay / alen;
      this.az[i] = laz / alen;

      const seg = s.seg >= 0 ? segments[s.seg] : null;
      if (!seg || !seg.ok || seg.kind === "Wait" || (hasRealTool && seg.tool?.name === "tool0")) {
        this.segKind[i] = 0;
      } else if (seg.kind === "L" || seg.kind === "C") {
        this.segKind[i] = 1;
        if (pxVal >= 0 && pxVal <= this.sx && pyVal >= 0 && pyVal <= this.sy && pzVal < this.sz) {
          if (pzVal < minCutZ) minCutZ = pzVal;
          if (pxVal < cutMinX) cutMinX = pxVal;
          if (pxVal > cutMaxX) cutMaxX = pxVal;
          if (pyVal < cutMinY) cutMinY = pyVal;
          if (pyVal > cutMaxY) cutMaxY = pyVal;
        }
      } else {
        this.segKind[i] = 2;
      }
    }

    const padXY = Math.max(0.25, this.config.cutterRadius || 6) + 18;
    if (cutMinX <= cutMaxX) {
      cutMinX = clamp(cutMinX - padXY, 0, this.sx);
      cutMaxX = clamp(cutMaxX + padXY, 0, this.sx);
      cutMinY = clamp(cutMinY - padXY, 0, this.sy);
      cutMaxY = clamp(cutMaxY + padXY, 0, this.sy);
    }

    this.xAxis = buildAxis(this.sx, this.nx, cutMinX, cutMaxX);
    this.yAxis = buildAxis(this.sy, this.ny, cutMinY, cutMaxY);
    this.xs = this.xAxis.coords;
    this.ys = this.yAxis.coords;
    this.wx = this.xAxis.weights;
    this.wy = this.yAxis.weights;
    this.dx = this.xAxis.denseStep;
    this.dy = this.yAxis.denseStep;

    const totalCells = this.nx * this.ny;
    this.heights = new Float32Array(totalCells);
    this.heights.fill(this.sz);
    this.flags = new Uint8Array(totalCells);

    this.depthScale = Number.isFinite(minCutZ) ? clamp(this.sz - minCutZ, 20, this.sz) : this.sz;
    this.cpStride = Math.max(250, Math.ceil(n / 12));
    this.checkpoints = new Map();
    this._resetState();
  }

  _resetState() {
    this.heights.fill(this.sz);
    this.flags.fill(CELL_UNCUT);
    this.currentSample = 0;
    this.removedMm3 = 0;
    this.rapidCells = 0;
    this.rapidSample = -1;
    this.collisionCells = 0;
    this.collisionSample = -1;
  }

  _saveCheckpoint(idx) {
    if (this.checkpoints.has(idx)) return;
    this.checkpoints.set(idx, {
      heights: this.heights.slice(),
      flags: this.flags.slice(),
      removedMm3: this.removedMm3,
      rapidCells: this.rapidCells,
      rapidSample: this.rapidSample,
      collisionCells: this.collisionCells,
      collisionSample: this.collisionSample,
    });
  }

  _restoreCheckpoint(idx, cp) {
    this.heights.set(cp.heights);
    this.flags.set(cp.flags);
    this.currentSample = idx;
    this.removedMm3 = cp.removedMm3;
    this.rapidCells = cp.rapidCells;
    this.rapidSample = cp.rapidSample;
    this.collisionCells = cp.collisionCells;
    this.collisionSample = cp.collisionSample;
  }

  heightAt(x, y) {
    const ix = this.xAxis.toNearest(x);
    const iy = this.yAxis.toNearest(y);
    return this.heights[iy * this.nx + ix];
  }

  flagAt(x, y) {
    const ix = this.xAxis.toNearest(x);
    const iy = this.yAxis.toNearest(y);
    return this.flags[iy * this.nx + ix];
  }

  _expandDirty(dirty, ix, iy) {
    if (ix < dirty.ix0) dirty.ix0 = ix;
    if (ix > dirty.ix1) dirty.ix1 = ix;
    if (iy < dirty.iy0) dirty.iy0 = iy;
    if (iy > dirty.iy1) dirty.iy1 = iy;
  }

  _stampPose(px, py, pz, ax, ay, az, isRapid, sampleIdx, dirty, checkSpindle = true) {
    const { sx, sy, sz, nx, ny, xs, ys, wx, wy, xAxis, yAxis, heights, flags } = this;
    const R = Math.max(0.25, this.config.cutterRadius || 6);
    const R2 = R * R;
    const L = Math.max(R, this.config.fluteLength || 50);
    const isBall = this.config.cutterType === "ball";
    const epsCut = 0.02;

    if (az > 0.05) {
      const a = Math.max(0, 1 - az * az);
      const sinT = Math.sqrt(a);
      const zMinCut = isBall ? pz + R * az - R : pz - R * sinT;
      if (zMinCut >= sz - epsCut) return;

      const sEff = Math.min(L, Math.max(isBall ? R : 0, (sz - pz + (isBall ? R : R * sinT)) / az));
      const ex = px + sEff * ax;
      const ey = py + sEff * ay;
      const minX = Math.min(px, ex) - R;
      const maxX = Math.max(px, ex) + R;
      const minY = Math.min(py, ey) - R;
      const maxY = Math.max(py, ey) + R;

      if (maxX >= 0 && minX <= sx && maxY >= 0 && minY <= sy) {
        const ix0 = xAxis.toFloor(minX);
        const ix1 = xAxis.toCeil(maxX);
        const iy0 = yAxis.toFloor(minY);
        const iy1 = yAxis.toCeil(maxY);

        if (a < 1e-7) {
          for (let iy = iy0; iy <= iy1; iy++) {
            const ry = ys[iy] - py;
            const ry2 = ry * ry;
            const wyv = wy[iy];
            const row = iy * nx;
            for (let ix = ix0; ix <= ix1; ix++) {
              const idx = row + ix;
              if (heights[idx] <= zMinCut + epsCut) continue;
              const rx = xs[ix] - px;
              const r2 = rx * rx + ry2;
              if (r2 > R2) continue;
              const zCut = isBall ? pz + R - Math.sqrt(R2 - r2) : pz;
              if (zCut < heights[idx] - epsCut) {
                const newH = zCut < 0 ? 0 : zCut;
                this.removedMm3 += (heights[idx] - newH) * wx[ix] * wyv;
                heights[idx] = newH;
                if (isRapid) {
                  if (!(flags[idx] & CELL_RAPID)) this.rapidCells++;
                  if (this.rapidSample < 0) this.rapidSample = sampleIdx;
                  flags[idx] |= CELL_RAPID;
                } else {
                  flags[idx] |= CELL_CUT;
                }
                this._expandDirty(dirty, ix, iy);
              }
            }
          }
        } else if (!isBall) {
          const invA = 1 / a;
          const invAz = 1 / az;
          for (let iy = iy0; iy <= iy1; iy++) {
            const ry = ys[iy] - py;
            const ry2 = ry * ry;
            const wyv = wy[iy];
            const row = iy * nx;
            for (let ix = ix0; ix <= ix1; ix++) {
              const idx = row + ix;
              if (heights[idx] <= zMinCut + epsCut) continue;
              const rx = xs[ix] - px;
              const r2 = rx * rx + ry2;
              const s0 = rx * ax + ry * ay;
              const disc = s0 * s0 + a * (R2 - r2);
              if (disc < 0) continue;
              const sq = Math.sqrt(disc);
              const bNeg = s0 * az;
              const dzLo = Math.max((bNeg - sq) * invA, -s0 * invAz);
              const dzHi = Math.min((bNeg + sq) * invA, (L - s0) * invAz);
              if (dzLo > dzHi) continue;
              const zCut = pz + dzLo;
              if (zCut < heights[idx] - epsCut) {
                const newH = zCut < 0 ? 0 : zCut;
                this.removedMm3 += (heights[idx] - newH) * wx[ix] * wyv;
                heights[idx] = newH;
                if (isRapid) {
                  if (!(flags[idx] & CELL_RAPID)) this.rapidCells++;
                  if (this.rapidSample < 0) this.rapidSample = sampleIdx;
                  flags[idx] |= CELL_RAPID;
                } else {
                  flags[idx] |= CELL_CUT;
                }
                this._expandDirty(dirty, ix, iy);
              }
            }
          }
        } else {
          const cx = px + R * ax;
          const cy = py + R * ay;
          const cz = pz + R * az;
          const Lcyl = Math.max(0, L - R);
          const invA = 1 / a;
          const invAz = 1 / az;
          for (let iy = iy0; iy <= iy1; iy++) {
            const ryc = ys[iy] - cy;
            const ryc2 = ryc * ryc;
            const wyv = wy[iy];
            const row = iy * nx;
            for (let ix = ix0; ix <= ix1; ix++) {
              const idx = row + ix;
              if (heights[idx] <= zMinCut + epsCut) continue;
              const rxc = xs[ix] - cx;
              const r2c = rxc * rxc + ryc2;
              let zCut = Infinity;
              if (r2c <= R2) {
                zCut = cz - Math.sqrt(R2 - r2c);
              }
              if (Lcyl > 0) {
                const s0 = rxc * ax + ryc * ay;
                const disc = s0 * s0 + a * (R2 - r2c);
                if (disc >= 0) {
                  const sq = Math.sqrt(disc);
                  const bNeg = s0 * az;
                  const dzLo = Math.max((bNeg - sq) * invA, -s0 * invAz);
                  const dzHi = Math.min((bNeg + sq) * invA, (Lcyl - s0) * invAz);
                  if (dzLo <= dzHi) {
                    const zCyl = cz + dzLo;
                    if (zCyl < zCut) zCut = zCyl;
                  }
                }
              }
              if (zCut === Infinity) continue;
              if (zCut < heights[idx] - epsCut) {
                const newH = zCut < 0 ? 0 : zCut;
                this.removedMm3 += (heights[idx] - newH) * wx[ix] * wyv;
                heights[idx] = newH;
                if (isRapid) {
                  if (!(flags[idx] & CELL_RAPID)) this.rapidCells++;
                  if (this.rapidSample < 0) this.rapidSample = sampleIdx;
                  flags[idx] |= CELL_RAPID;
                } else {
                  flags[idx] |= CELL_CUT;
                }
                this._expandDirty(dirty, ix, iy);
              }
            }
          }
        }
      }

      // Spindle nose collision check (only above flute length L).
      const Rs = this.config.spindleRadius || 0;
      const Lsp = this.config.spindleLength || 120;
      if (checkSpindle && Rs > 0 && Lsp > 0) {
        const Rs2 = Rs * Rs;
        const Ls0 = L;
        const Ls1 = L + Lsp;
        const tol = 0.5;
        const zSpindleMin = pz + Ls0 * az - Rs * sinT;
        if (zSpindleMin < sz - tol) {
          const sSpMax = Math.min(Ls1, (sz - pz + Rs * sinT) / az);
          if (sSpMax > Ls0) {
            const p0x = px + Ls0 * ax, p0y = py + Ls0 * ay;
            const p1x = px + sSpMax * ax, p1y = py + sSpMax * ay;
            const sMinX = Math.min(p0x, p1x) - Rs;
            const sMaxX = Math.max(p0x, p1x) + Rs;
            const sMinY = Math.min(p0y, p1y) - Rs;
            const sMaxY = Math.max(p0y, p1y) + Rs;
            if (sMaxX >= 0 && sMinX <= sx && sMaxY >= 0 && sMinY <= sy) {
              const ix0 = xAxis.toFloor(sMinX);
              const ix1 = xAxis.toCeil(sMaxX);
              const iy0 = yAxis.toFloor(sMinY);
              const iy1 = yAxis.toCeil(sMaxY);

              if (a < 1e-7) {
                for (let iy = iy0; iy <= iy1; iy++) {
                  const ry = ys[iy] - py;
                  const ry2 = ry * ry;
                  const row = iy * nx;
                  for (let ix = ix0; ix <= ix1; ix++) {
                    const idx = row + ix;
                    if (heights[idx] <= zSpindleMin + tol) continue;
                    const rx = xs[ix] - px;
                    if (rx * rx + ry2 <= Rs2) {
                      if (!(flags[idx] & CELL_COLLISION)) this.collisionCells++;
                      if (this.collisionSample < 0) this.collisionSample = sampleIdx;
                      flags[idx] |= CELL_COLLISION;
                      this._expandDirty(dirty, ix, iy);
                    }
                  }
                }
              } else {
                const invA = 1 / a;
                const invAz = 1 / az;
                for (let iy = iy0; iy <= iy1; iy++) {
                  const ry = ys[iy] - py;
                  const ry2 = ry * ry;
                  const row = iy * nx;
                  for (let ix = ix0; ix <= ix1; ix++) {
                    const idx = row + ix;
                    if (heights[idx] <= zSpindleMin + tol) continue;
                    const rx = xs[ix] - px;
                    const r2 = rx * rx + ry2;
                    const s0 = rx * ax + ry * ay;
                    const disc = s0 * s0 + a * (Rs2 - r2);
                    if (disc < 0) continue;
                    const sq = Math.sqrt(disc);
                    const bNeg = s0 * az;
                    const dzLo = Math.max((bNeg - sq) * invA, (Ls0 - s0) * invAz);
                    const dzHi = Math.min((bNeg + sq) * invA, (Ls1 - s0) * invAz);
                    if (dzLo > dzHi) continue;
                    if (pz + dzLo < heights[idx] - tol) {
                      if (!(flags[idx] & CELL_COLLISION)) this.collisionCells++;
                      if (this.collisionSample < 0) this.collisionSample = sampleIdx;
                      flags[idx] |= CELL_COLLISION;
                      this._expandDirty(dirty, ix, iy);
                    }
                  }
                }
              }
            }
          }
        }
      }
    } else if (Math.abs(az) <= 0.05) {
      // Near-horizontal cutter fallback (avoids 1/az blow-up).
      const ex = px + L * ax;
      const ey = py + L * ay;
      const minX = Math.min(px, ex) - R;
      const maxX = Math.max(px, ex) + R;
      const minY = Math.min(py, ey) - R;
      const maxY = Math.max(py, ey) + R;
      const zMinRough = Math.min(pz, pz + L * az) - R;
      const zMaxRough = Math.max(pz, pz + L * az) + R;
      if (zMinRough < sz - epsCut && zMaxRough > 0 && maxX >= 0 && minX <= sx && maxY >= 0 && minY <= sy) {
        const ix0 = xAxis.toFloor(minX);
        const ix1 = xAxis.toCeil(maxX);
        const iy0 = yAxis.toFloor(minY);
        const iy1 = yAxis.toCeil(maxY);
        for (let iy = iy0; iy <= iy1; iy++) {
          const ry = ys[iy] - py;
          const wyv = wy[iy];
          const row = iy * nx;
          for (let ix = ix0; ix <= ix1; ix++) {
            const rx = xs[ix] - px;
            const s0 = rx * ax + ry * ay;
            if (s0 < (isBall ? -R : 0) || s0 > L) continue;
            const sClamped = clamp(s0, 0, L);
            const dPerp2 = (rx - sClamped * ax) ** 2 + (ry - sClamped * ay) ** 2;
            if (dPerp2 > R2) continue;
            const zCut = pz + sClamped * az - Math.sqrt(R2 - dPerp2);
            const idx = row + ix;
            if (zCut < heights[idx] - epsCut) {
              const newH = zCut < 0 ? 0 : zCut;
              this.removedMm3 += (heights[idx] - newH) * wx[ix] * wyv;
              heights[idx] = newH;
              if (isRapid) {
                if (!(flags[idx] & CELL_RAPID)) this.rapidCells++;
                if (this.rapidSample < 0) this.rapidSample = sampleIdx;
                flags[idx] |= CELL_RAPID;
              } else {
                flags[idx] |= CELL_CUT;
              }
              this._expandDirty(dirty, ix, iy);
            }
          }
        }
      }
    }
  }

  _checkSideMountHead(sampleIdx, dirty) {
    const probes = this.headProbes;
    const q = this.samples[sampleIdx]?.q;
    if (!probes || !q) return;

    const M = mmul(this.stockRot, matFromQ(q));
    const m00 = M[0][0], m01 = M[0][1], m02 = M[0][2];
    const m10 = M[1][0], m11 = M[1][1], m12 = M[1][2];
    const m20 = M[2][0], m21 = M[2][1], m22 = M[2][2];

    const pxVal = this.px[sampleIdx];
    const pyVal = this.py[sampleIdx];
    const pzVal = this.pz[sampleIdx];
    const { sx, sy, sz, nx, ny, xAxis, yAxis, heights, flags } = this;
    const zMaxCheck = sz - 0.5;

    for (let k = 0; k < probes.length; k += 3) {
      const lx = probes[k], ly = probes[k + 1], lz = probes[k + 2];
      const hz = m20 * lx + m21 * ly + m22 * lz + pzVal;
      if (hz >= zMaxCheck) continue;

      const hx = m00 * lx + m01 * ly + m02 * lz + pxVal;
      const hy = m10 * lx + m11 * ly + m12 * lz + pyVal;
      if (hx < 0 || hx > sx || hy < 0 || hy > sy) continue;

      const ix = xAxis.toNearest(hx);
      const iy = yAxis.toNearest(hy);
      if (hz >= heights[iy * nx + ix] - 0.5) continue;

      const x0 = Math.max(0, ix - 1);
      const x1 = Math.min(nx - 1, ix + 1);
      const y0 = Math.max(0, iy - 1);
      const y1 = Math.min(ny - 1, iy + 1);
      for (let cy = y0; cy <= y1; cy++) {
        const row = cy * nx;
        for (let cx = x0; cx <= x1; cx++) {
          const idx = row + cx;
          if (heights[idx] > hz + 0.5) {
            if (!(flags[idx] & CELL_COLLISION)) this.collisionCells++;
            if (this.collisionSample < 0) this.collisionSample = sampleIdx;
            flags[idx] |= CELL_COLLISION;
            this._expandDirty(dirty, cx, cy);
          }
        }
      }
    }
  }

  _advanceTo(target, dirty) {
    const { sx, sy, sz, px, py, pz, ax, ay, az, segKind } = this;
    const R = Math.max(0.25, this.config.cutterRadius || 6);
    const L = Math.max(R, this.config.fluteLength || 50);
    const margin = R + L + (this.config.spindleRadius || 0);
    const stepLen = Math.max(1.0, R * 0.7);

    for (let i = this.currentSample + 1; i <= target; i++) {
      const kind = segKind[i];
      if (kind !== 0) {
        const isRapid = kind === 2;
        const x0 = px[i - 1], y0 = py[i - 1], z0 = pz[i - 1];
        const x1 = px[i], y1 = py[i], z1 = pz[i];

        const segMinZ = Math.min(z0, z1) - margin;
        const segMaxZ = Math.max(z0, z1) + margin;
        const segMinX = Math.min(x0, x1) - margin;
        const segMaxX = Math.max(x0, x1) + margin;
        const segMinY = Math.min(y0, y1) - margin;
        const segMaxY = Math.max(y0, y1) + margin;

        if (segMinZ <= sz && segMaxZ >= 0 && segMaxX >= 0 && segMinX <= sx && segMaxY >= 0 && segMinY <= sy) {
          const ax0 = ax[i - 1], ay0 = ay[i - 1], az0 = az[i - 1];
          const ax1 = ax[i], ay1 = ay[i], az1 = az[i];
          const dist = Math.hypot(x1 - x0, y1 - y0, z1 - z0);
          const dAxis = Math.hypot(ax1 - ax0, ay1 - ay0, az1 - az0);
          if (dist > stepLen || dAxis > 0.04) {
            const sub = Math.min(64, Math.max(1, Math.ceil(Math.max(dist / stepLen, dAxis / 0.04))));
            const spStride = Math.max(1, Math.ceil(sub / Math.max(1, Math.ceil(dist / Math.max(4, (this.config.spindleRadius || 10) * 0.25)))));
            for (let k = 1; k <= sub; k++) {
              const u = k / sub;
              let lax = ax0 + (ax1 - ax0) * u;
              let lay = ay0 + (ay1 - ay0) * u;
              let laz = az0 + (az1 - az0) * u;
              const alen = Math.hypot(lax, lay, laz) || 1;
              this._stampPose(
                x0 + (x1 - x0) * u,
                y0 + (y1 - y0) * u,
                z0 + (z1 - z0) * u,
                lax / alen,
                lay / alen,
                laz / alen,
                isRapid,
                i,
                dirty,
                k === sub || k % spStride === 0
              );
            }
          } else {
            this._stampPose(x1, y1, z1, ax1, ay1, az1, isRapid, i, dirty, true);
          }
        }
        if (this.headProbes && this.pz[i] < sz + 260) {
          this._checkSideMountHead(i, dirty);
        }
      }
      if (i % this.cpStride === 0) {
        this._saveCheckpoint(i);
      }
    }
    this.currentSample = target;
  }

  /** Carve or rewind stock state to match sample index `targetSample`. */
  seekTo(targetSample) {
    if (this.n === 0) return { changed: false, dirty: null };
    const target = clamp(targetSample | 0, 0, this.n - 1);
    if (target === this.currentSample) return { changed: false, dirty: null };

    const dirty = { ix0: this.nx, ix1: -1, iy0: this.ny, iy1: -1 };
    let fullDirty = false;

    if (target < this.currentSample) {
      let bestCpIdx = 0;
      let bestCp = null;
      for (const [idx, cp] of this.checkpoints) {
        if (idx <= target && idx > bestCpIdx) {
          bestCpIdx = idx;
          bestCp = cp;
        }
      }
      if (bestCp) this._restoreCheckpoint(bestCpIdx, bestCp);
      else this._resetState();
      fullDirty = true;
    } else {
      let bestCpIdx = this.currentSample;
      let bestCp = null;
      for (const [idx, cp] of this.checkpoints) {
        if (idx > bestCpIdx && idx <= target) {
          bestCpIdx = idx;
          bestCp = cp;
        }
      }
      if (bestCp) {
        this._restoreCheckpoint(bestCpIdx, bestCp);
        fullDirty = true;
      }
    }

    this._advanceTo(target, dirty);

    if (fullDirty) {
      return { changed: true, dirty: { ix0: 0, ix1: this.nx - 1, iy0: 0, iy1: this.ny - 1 } };
    }
    if (dirty.ix0 <= dirty.ix1 && dirty.iy0 <= dirty.iy1) {
      return { changed: true, dirty };
    }
    return { changed: false, dirty: null };
  }

  stats() {
    const totalMm3 = this.sx * this.sy * this.sz;
    const removedMm3 = this.removedMm3;
    const removedPct = totalMm3 > 0 ? clamp((removedMm3 / totalMm3) * 100, 0, 100) : 0;
    return {
      removedMm3,
      removedPct,
      totalMm3,
      rapidCells: this.rapidCells,
      rapidSample: this.rapidSample,
      collisionCells: this.collisionCells,
      collisionSample: this.collisionSample,
      sampleIdx: this.currentSample,
    };
  }

  dispose() {
    this.checkpoints.clear();
  }
}
