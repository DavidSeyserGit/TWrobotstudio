/**
 * Offline 2.5D/6-axis heightfield stock simulation (material removal + collisions).
 * Pure ES module (no three.js dependency). Units: mm.
 */

import { IDENTITY_POSE, clamp, matFromQ, mmul, poseInv, qrot } from "./math.js";
import {
  CELL_COLLISION, CELL_CUT, CELL_RAPID, CELL_UNCUT,
  buildAxis, buildSideMountProbes, cutterAxisUpLocal,
  detectStockConfig, levelWobjFrame, resolveStockFrame, resolveWobjStockFrame,
} from "./stockConfig.js";

export {
  CELL_COLLISION, CELL_CUT, CELL_RAPID, CELL_UNCUT,
  cutterAxisUpLocal, detectStockConfig, levelWobjFrame, resolveStockFrame, resolveWobjStockFrame,
};

/** Lower Z intersection of a vertical line at offset (rx, ry) with a tilted cylinder [sMin..sMax], or Infinity. */
function tiltedCylDz(rx, ry, ax, ay, az, a, invA, invAz, R2, sMin, sMax) {
  const s0 = rx * ax + ry * ay;
  const disc = s0 * s0 + a * (R2 - (rx * rx + ry * ry));
  if (disc < 0) return Infinity;
  const sq = Math.sqrt(disc), bNeg = s0 * az;
  const dzLo = Math.max((bNeg - sq) * invA, (sMin - s0) * invAz);
  const dzHi = Math.min((bNeg + sq) * invA, (sMax - s0) * invAz);
  return dzLo <= dzHi ? dzLo : Infinity;
}

export class StockSimulation {
  constructor(result, config) {
    this.config = { ...config, size: config.size.slice(0, 3), offset: (config.offset || [0, 0, 0]).slice(0, 3) };
    this.sx = Math.max(10, this.config.size[0]);
    this.sy = Math.max(10, this.config.size[1]);
    this.sz = Math.max(5, this.config.size[2]);

    const res = clamp(Math.round(config.resolution || 360), 40, 800);
    const cellSize = Math.max(this.sx, this.sy) / Math.max(20, res - 1);
    this.nx = Math.max(8, Math.round(this.sx / cellSize) + 1);
    this.ny = Math.max(8, Math.round(this.sy / cellSize) + 1);

    const samples = result?.samples || [], segments = result?.segments || [];
    const n = samples.length;
    this.n = n;
    this.px = new Float32Array(n); this.py = new Float32Array(n); this.pz = new Float32Array(n);
    this.ax = new Float32Array(n); this.ay = new Float32Array(n); this.az = new Float32Array(n);
    this.segKind = new Uint8Array(n);

    const mountedSeg = segments.find((s) => s.tool && s.tool.name !== "tool0" && Math.hypot(...s.tool.tframe.p) > 1);
    const hasRealTool = Boolean(mountedSeg);
    const stockInv = poseInv(this.config.frame || IDENTITY_POSE);
    const R = matFromQ(stockInv.q), tp = stockInv.p;
    this.stockRot = R;
    this.stockOffset = tp;
    this.samples = samples;
    this.headProbes = (this.config.spindleRadius || 0) > 0 && mountedSeg
      ? buildSideMountProbes(mountedSeg.tool, this.config) : null;
    const localUp = cutterAxisUpLocal(this.config.cutterAxis || "+Z");
    this.localUp = localUp;

    let minCutZ = Infinity, cutMinX = Infinity, cutMaxX = -Infinity, cutMinY = Infinity, cutMaxY = -Infinity;
    for (let i = 0; i < n; i++) {
      const s = samples[i], [wx, wy, wz] = s.p;
      const pxVal = R[0][0] * wx + R[0][1] * wy + R[0][2] * wz + tp[0];
      const pyVal = R[1][0] * wx + R[1][1] * wy + R[1][2] * wz + tp[1];
      const pzVal = R[2][0] * wx + R[2][1] * wy + R[2][2] * wz + tp[2];
      this.px[i] = pxVal; this.py[i] = pyVal; this.pz[i] = pzVal;

      const wa = s.q ? qrot(s.q, localUp) : (s.a || [0, 0, 1]);
      const lax = R[0][0] * wa[0] + R[0][1] * wa[1] + R[0][2] * wa[2];
      const lay = R[1][0] * wa[0] + R[1][1] * wa[1] + R[1][2] * wa[2];
      const laz = R[2][0] * wa[0] + R[2][1] * wa[1] + R[2][2] * wa[2];
      const alen = Math.hypot(lax, lay, laz) || 1;
      this.ax[i] = lax / alen; this.ay[i] = lay / alen; this.az[i] = laz / alen;

      const seg = s.seg >= 0 ? segments[s.seg] : null;
      if (!seg || !seg.ok || seg.kind === "Wait" || (hasRealTool && seg.tool?.name === "tool0")) {
        this.segKind[i] = 0;
      } else if (seg.kind === "L" || seg.kind === "C") {
        this.segKind[i] = 1;
        if (pxVal >= 0 && pxVal <= this.sx && pyVal >= 0 && pyVal <= this.sy && pzVal < this.sz) {
          if (pzVal < minCutZ) minCutZ = pzVal;
          if (pxVal < cutMinX) cutMinX = pxVal; if (pxVal > cutMaxX) cutMaxX = pxVal;
          if (pyVal < cutMinY) cutMinY = pyVal; if (pyVal > cutMaxY) cutMaxY = pyVal;
        }
      } else {
        this.segKind[i] = 2;
      }
    }

    const padXY = Math.max(0.25, this.config.cutterRadius || 6) + 18;
    if (cutMinX <= cutMaxX) {
      cutMinX = clamp(cutMinX - padXY, 0, this.sx); cutMaxX = clamp(cutMaxX + padXY, 0, this.sx);
      cutMinY = clamp(cutMinY - padXY, 0, this.sy); cutMaxY = clamp(cutMaxY + padXY, 0, this.sy);
    }

    this.xAxis = buildAxis(this.sx, this.nx, cutMinX, cutMaxX);
    this.yAxis = buildAxis(this.sy, this.ny, cutMinY, cutMaxY);
    this.xs = this.xAxis.coords; this.ys = this.yAxis.coords;
    this.wx = this.xAxis.weights; this.wy = this.yAxis.weights;
    this.dx = this.xAxis.denseStep; this.dy = this.yAxis.denseStep;

    this.heights = new Float32Array(this.nx * this.ny);
    this.flags = new Uint8Array(this.nx * this.ny);
    this.depthScale = Number.isFinite(minCutZ) ? clamp(this.sz - minCutZ, 20, this.sz) : this.sz;
    this.cpStride = Math.max(250, Math.ceil(n / 12));
    this.checkpoints = new Map();
    this._resetState();
  }

  _resetState() {
    this.heights.fill(this.sz);
    this.flags.fill(CELL_UNCUT);
    this.currentSample = 0; this.removedMm3 = 0;
    this.rapidCells = 0; this.rapidSample = -1;
    this.collisionCells = 0; this.collisionSample = -1;
  }

  _saveCheckpoint(idx) {
    if (this.checkpoints.has(idx)) return;
    this.checkpoints.set(idx, {
      heights: this.heights.slice(), flags: this.flags.slice(),
      removedMm3: this.removedMm3, rapidCells: this.rapidCells, rapidSample: this.rapidSample,
      collisionCells: this.collisionCells, collisionSample: this.collisionSample,
    });
  }

  _restoreCheckpoint(idx, cp) {
    this.heights.set(cp.heights); this.flags.set(cp.flags);
    this.currentSample = idx; this.removedMm3 = cp.removedMm3;
    this.rapidCells = cp.rapidCells; this.rapidSample = cp.rapidSample;
    this.collisionCells = cp.collisionCells; this.collisionSample = cp.collisionSample;
  }

  heightAt(x, y) { return this.heights[this.yAxis.toNearest(y) * this.nx + this.xAxis.toNearest(x)]; }
  flagAt(x, y) { return this.flags[this.yAxis.toNearest(y) * this.nx + this.xAxis.toNearest(x)]; }

  _expandDirty(d, ix, iy) {
    if (ix < d.ix0) d.ix0 = ix; if (ix > d.ix1) d.ix1 = ix;
    if (iy < d.iy0) d.iy0 = iy; if (iy > d.iy1) d.iy1 = iy;
  }

  _applyCut(idx, ix, iy, wyv, zCut, isRapid, sampleIdx, dirty) {
    if (zCut >= this.heights[idx] - 0.02) return;
    const newH = zCut < 0 ? 0 : zCut;
    this.removedMm3 += (this.heights[idx] - newH) * this.wx[ix] * wyv;
    this.heights[idx] = newH;
    if (isRapid) {
      if (!(this.flags[idx] & CELL_RAPID)) this.rapidCells++;
      if (this.rapidSample < 0) this.rapidSample = sampleIdx;
      this.flags[idx] |= CELL_RAPID;
    } else {
      this.flags[idx] |= CELL_CUT;
    }
    this._expandDirty(dirty, ix, iy);
  }

  _markCollision(idx, ix, iy, sampleIdx, dirty) {
    if (!(this.flags[idx] & CELL_COLLISION)) this.collisionCells++;
    if (this.collisionSample < 0) this.collisionSample = sampleIdx;
    this.flags[idx] |= CELL_COLLISION;
    this._expandDirty(dirty, ix, iy);
  }

  _stampPose(px, py, pz, ax, ay, az, isRapid, sampleIdx, dirty, checkSpindle = true) {
    const { sx, sy, sz, nx, xs, ys, wy, xAxis, yAxis, heights } = this;
    const R = Math.max(0.25, this.config.cutterRadius || 6), R2 = R * R;
    const L = Math.max(R, this.config.fluteLength || 50);
    const isBall = this.config.cutterType === "ball", epsCut = 0.02;

    if (az > 0.05) {
      const a = Math.max(0, 1 - az * az), sinT = Math.sqrt(a);
      const zMinCut = isBall ? pz + R * az - R : pz - R * sinT;
      if (zMinCut >= sz - epsCut) return;

      const sEff = Math.min(L, Math.max(isBall ? R : 0, (sz - pz + (isBall ? R : R * sinT)) / az));
      const ex = px + sEff * ax, ey = py + sEff * ay;
      const minX = Math.min(px, ex) - R, maxX = Math.max(px, ex) + R;
      const minY = Math.min(py, ey) - R, maxY = Math.max(py, ey) + R;

      if (maxX >= 0 && minX <= sx && maxY >= 0 && minY <= sy) {
        const ix0 = xAxis.toFloor(minX), ix1 = xAxis.toCeil(maxX);
        const iy0 = yAxis.toFloor(minY), iy1 = yAxis.toCeil(maxY);
        const invA = a >= 1e-7 ? 1 / a : 0, invAz = 1 / az;
        const cx = px + R * ax, cy = py + R * ay, cz = pz + R * az, Lcyl = Math.max(0, L - R);

        for (let iy = iy0; iy <= iy1; iy++) {
          const wyv = wy[iy], row = iy * nx;
          const ry = ys[iy] - (isBall && a >= 1e-7 ? cy : py), ry2 = ry * ry;
          for (let ix = ix0; ix <= ix1; ix++) {
            const idx = row + ix;
            if (heights[idx] <= zMinCut + epsCut) continue;
            let zCut = Infinity;
            if (a < 1e-7) {
              const rx = xs[ix] - px, r2 = rx * rx + ry2;
              if (r2 <= R2) zCut = isBall ? pz + R - Math.sqrt(R2 - r2) : pz;
            } else if (!isBall) {
              const dz = tiltedCylDz(xs[ix] - px, ry, ax, ay, az, a, invA, invAz, R2, 0, L);
              if (dz !== Infinity) zCut = pz + dz;
            } else {
              const rxc = xs[ix] - cx, r2c = rxc * rxc + ry2;
              if (r2c <= R2) zCut = cz - Math.sqrt(R2 - r2c);
              if (Lcyl > 0) {
                const dz = tiltedCylDz(rxc, ry, ax, ay, az, a, invA, invAz, R2, 0, Lcyl);
                if (dz !== Infinity && cz + dz < zCut) zCut = cz + dz;
              }
            }
            if (zCut !== Infinity) this._applyCut(idx, ix, iy, wyv, zCut, isRapid, sampleIdx, dirty);
          }
        }
      }

      const Rs = this.config.spindleRadius || 0, Lsp = this.config.spindleLength || 120;
      if (checkSpindle && Rs > 0 && Lsp > 0) {
        const Rs2 = Rs * Rs, Ls0 = L, Ls1 = L + Lsp, tol = 0.5;
        const zSpMin = pz + Ls0 * az - Rs * sinT;
        if (zSpMin < sz - tol) {
          const sSpMax = Math.min(Ls1, (sz - pz + Rs * sinT) / az);
          if (sSpMax > Ls0) {
            const p0x = px + Ls0 * ax, p0y = py + Ls0 * ay, p1x = px + sSpMax * ax, p1y = py + sSpMax * ay;
            const sMinX = Math.min(p0x, p1x) - Rs, sMaxX = Math.max(p0x, p1x) + Rs;
            const sMinY = Math.min(p0y, p1y) - Rs, sMaxY = Math.max(p0y, p1y) + Rs;
            if (sMaxX >= 0 && sMinX <= sx && sMaxY >= 0 && sMinY <= sy) {
              const ix0 = xAxis.toFloor(sMinX), ix1 = xAxis.toCeil(sMaxX);
              const iy0 = yAxis.toFloor(sMinY), iy1 = yAxis.toCeil(sMaxY);
              const invA = a >= 1e-7 ? 1 / a : 0, invAz = 1 / az;
              for (let iy = iy0; iy <= iy1; iy++) {
                const ry = ys[iy] - py, ry2 = ry * ry, row = iy * nx;
                for (let ix = ix0; ix <= ix1; ix++) {
                  const idx = row + ix;
                  if (heights[idx] <= zSpMin + tol) continue;
                  const rx = xs[ix] - px;
                  const hit = a < 1e-7
                    ? (rx * rx + ry2 <= Rs2)
                    : (pz + tiltedCylDz(rx, ry, ax, ay, az, a, invA, invAz, Rs2, Ls0, Ls1) < heights[idx] - tol);
                  if (hit) this._markCollision(idx, ix, iy, sampleIdx, dirty);
                }
              }
            }
          }
        }
      }
    } else if (Math.abs(az) <= 0.05) {
      const ex = px + L * ax, ey = py + L * ay;
      const minX = Math.min(px, ex) - R, maxX = Math.max(px, ex) + R;
      const minY = Math.min(py, ey) - R, maxY = Math.max(py, ey) + R;
      if (Math.min(pz, pz + L * az) - R < sz - epsCut && Math.max(pz, pz + L * az) + R > 0
        && maxX >= 0 && minX <= sx && maxY >= 0 && minY <= sy) {
        const ix0 = xAxis.toFloor(minX), ix1 = xAxis.toCeil(maxX);
        const iy0 = yAxis.toFloor(minY), iy1 = yAxis.toCeil(maxY);
        for (let iy = iy0; iy <= iy1; iy++) {
          const ry = ys[iy] - py, wyv = wy[iy], row = iy * nx;
          for (let ix = ix0; ix <= ix1; ix++) {
            const rx = xs[ix] - px, s0 = rx * ax + ry * ay;
            if (s0 < (isBall ? -R : 0) || s0 > L) continue;
            const sc = clamp(s0, 0, L), dPerp2 = (rx - sc * ax) ** 2 + (ry - sc * ay) ** 2;
            if (dPerp2 <= R2) this._applyCut(row + ix, ix, iy, wyv, pz + sc * az - Math.sqrt(R2 - dPerp2), isRapid, sampleIdx, dirty);
          }
        }
      }
    }
  }

  _checkSideMountHead(sampleIdx, dirty) {
    const probes = this.headProbes, q = this.samples[sampleIdx]?.q;
    if (!probes || !q) return;
    const M = mmul(this.stockRot, matFromQ(q));
    const pxVal = this.px[sampleIdx], pyVal = this.py[sampleIdx], pzVal = this.pz[sampleIdx];
    const { sx, sy, sz, nx, ny, xAxis, yAxis, heights } = this;
    for (let k = 0; k < probes.length; k += 3) {
      const lx = probes[k], ly = probes[k + 1], lz = probes[k + 2];
      const hz = M[2][0] * lx + M[2][1] * ly + M[2][2] * lz + pzVal;
      if (hz >= sz - 0.5) continue;
      const hx = M[0][0] * lx + M[0][1] * ly + M[0][2] * lz + pxVal;
      const hy = M[1][0] * lx + M[1][1] * ly + M[1][2] * lz + pyVal;
      if (hx < 0 || hx > sx || hy < 0 || hy > sy) continue;
      const ix = xAxis.toNearest(hx), iy = yAxis.toNearest(hy);
      if (hz >= heights[iy * nx + ix] - 0.5) continue;
      for (let cy = Math.max(0, iy - 1); cy <= Math.min(ny - 1, iy + 1); cy++) {
        for (let cx = Math.max(0, ix - 1); cx <= Math.min(nx - 1, ix + 1); cx++) {
          const idx = cy * nx + cx;
          if (heights[idx] > hz + 0.5) this._markCollision(idx, cx, cy, sampleIdx, dirty);
        }
      }
    }
  }

  _advanceTo(target, dirty) {
    const { sx, sy, sz, px, py, pz, ax, ay, az, segKind } = this;
    const R = Math.max(0.25, this.config.cutterRadius || 6), L = Math.max(R, this.config.fluteLength || 50);
    const margin = R + L + (this.config.spindleRadius || 0), stepLen = Math.max(1.0, R * 0.7);
    for (let i = this.currentSample + 1; i <= target; i++) {
      const kind = segKind[i];
      if (kind !== 0) {
        const isRapid = kind === 2, x0 = px[i - 1], y0 = py[i - 1], z0 = pz[i - 1], x1 = px[i], y1 = py[i], z1 = pz[i];
        if (Math.min(z0, z1) - margin <= sz && Math.max(z0, z1) + margin >= 0
          && Math.max(x0, x1) + margin >= 0 && Math.min(x0, x1) - margin <= sx
          && Math.max(y0, y1) + margin >= 0 && Math.min(y0, y1) - margin <= sy) {
          const ax0 = ax[i - 1], ay0 = ay[i - 1], az0 = az[i - 1], ax1 = ax[i], ay1 = ay[i], az1 = az[i];
          const dist = Math.hypot(x1 - x0, y1 - y0, z1 - z0), dAxis = Math.hypot(ax1 - ax0, ay1 - ay0, az1 - az0);
          if (dist > stepLen || dAxis > 0.04) {
            const sub = Math.min(64, Math.max(1, Math.ceil(Math.max(dist / stepLen, dAxis / 0.04))));
            const spStride = Math.max(1, Math.ceil(sub / Math.max(1, Math.ceil(dist / Math.max(4, (this.config.spindleRadius || 10) * 0.25)))));
            for (let k = 1; k <= sub; k++) {
              const u = k / sub, lax = ax0 + (ax1 - ax0) * u, lay = ay0 + (ay1 - ay0) * u, laz = az0 + (az1 - az0) * u;
              const alen = Math.hypot(lax, lay, laz) || 1;
              this._stampPose(x0 + (x1 - x0) * u, y0 + (y1 - y0) * u, z0 + (z1 - z0) * u, lax / alen, lay / alen, laz / alen, isRapid, i, dirty, k === sub || k % spStride === 0);
            }
          } else this._stampPose(x1, y1, z1, ax1, ay1, az1, isRapid, i, dirty, true);
        }
        if (this.headProbes && this.pz[i] < sz + 260) this._checkSideMountHead(i, dirty);
      }
      if (i % this.cpStride === 0) this._saveCheckpoint(i);
    }
    this.currentSample = target;
  }

  seekTo(targetSample) {
    if (this.n === 0) return { changed: false, dirty: null };
    const target = clamp(targetSample | 0, 0, this.n - 1);
    if (target === this.currentSample) return { changed: false, dirty: null };
    const dirty = { ix0: this.nx, ix1: -1, iy0: this.ny, iy1: -1 };
    let bestIdx = target < this.currentSample ? 0 : this.currentSample, bestCp = null;
    for (const [idx, cp] of this.checkpoints) if (idx > bestIdx && idx <= target) { bestIdx = idx; bestCp = cp; }
    let fullDirty = false;
    if (bestCp) { this._restoreCheckpoint(bestIdx, bestCp); fullDirty = true; }
    else if (target < this.currentSample) { this._resetState(); fullDirty = true; }
    this._advanceTo(target, dirty);
    if (fullDirty) return { changed: true, dirty: { ix0: 0, ix1: this.nx - 1, iy0: 0, iy1: this.ny - 1 } };
    return dirty.ix0 <= dirty.ix1 && dirty.iy0 <= dirty.iy1 ? { changed: true, dirty } : { changed: false, dirty: null };
  }

  stats() {
    const totalMm3 = this.sx * this.sy * this.sz;
    return {
      removedMm3: this.removedMm3, removedPct: totalMm3 > 0 ? clamp((this.removedMm3 / totalMm3) * 100, 0, 100) : 0,
      totalMm3, rapidCells: this.rapidCells, rapidSample: this.rapidSample,
      collisionCells: this.collisionCells, collisionSample: this.collisionSample, sampleIdx: this.currentSample,
    };
  }

  stampWorldSegment(p0, q0, p1, q1, isRapid = false) {
    const dirty = { ix0: this.nx, ix1: -1, iy0: this.ny, iy1: -1 };
    const R = this.stockRot, tp = this.stockOffset, up = this.localUp;
    const toP = (p) => [
      R[0][0] * p[0] + R[0][1] * p[1] + R[0][2] * p[2] + tp[0],
      R[1][0] * p[0] + R[1][1] * p[1] + R[1][2] * p[2] + tp[1],
      R[2][0] * p[0] + R[2][1] * p[1] + R[2][2] * p[2] + tp[2],
    ];
    const toA = (q) => {
      const wa = qrot(q, up);
      const lx = R[0][0] * wa[0] + R[0][1] * wa[1] + R[0][2] * wa[2];
      const ly = R[1][0] * wa[0] + R[1][1] * wa[1] + R[1][2] * wa[2];
      const lz = R[2][0] * wa[0] + R[2][1] * wa[1] + R[2][2] * wa[2];
      const al = Math.hypot(lx, ly, lz) || 1;
      return [lx / al, ly / al, lz / al];
    };
    const [x0, y0, z0] = toP(p0), [x1, y1, z1] = toP(p1);
    const [ax0, ay0, az0] = toA(q0), [ax1, ay1, az1] = toA(q1);
    const stepLen = Math.max(0.6, Math.min(this.dx, this.dy) * 0.65);
    const dist = Math.hypot(x1 - x0, y1 - y0, z1 - z0);
    const sub = Math.min(48, Math.max(1, Math.ceil(dist / stepLen)));
    for (let k = 1; k <= sub; k++) {
      const u = k / sub, lx = ax0 + (ax1 - ax0) * u, ly = ay0 + (ay1 - ay0) * u, lz = az0 + (az1 - az0) * u;
      const al = Math.hypot(lx, ly, lz) || 1;
      this._stampPose(x0 + (x1 - x0) * u, y0 + (y1 - y0) * u, z0 + (z1 - z0) * u, lx / al, ly / al, lz / al, isRapid, ++this.currentSample, dirty, false);
    }
    return dirty.ix0 <= dirty.ix1 && dirty.iy0 <= dirty.iy1 ? dirty : null;
  }

  resetStock() {
    this._resetState();
    return { ix0: 0, ix1: this.nx - 1, iy0: 0, iy1: this.ny - 1 };
  }

  dispose() { this.checkpoints.clear(); }
}
