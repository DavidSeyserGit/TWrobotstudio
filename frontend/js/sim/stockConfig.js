/**
 * Stock block auto-detection, axis grid builders, frame alignment, and
 * 90-degree side-mounted Fraese_mit_FTS head collision probe geometry.
 * Pure ES module (no three.js dependency). Units: mm.
 */

import {
  IDENTITY_POSE, clamp, matFromQ, poseInv, poseMul,
  qconj, qrot, vadd, vcross, vdot, vnorm, vscale, vsub,
} from "./math.js";

export const CELL_UNCUT = 0;
export const CELL_CUT = 1;
export const CELL_RAPID = 2;
export const CELL_COLLISION = 4;

const AXIS_UP = {
  "+X": [-1, 0, 0], "-X": [1, 0, 0],
  "+Y": [0, -1, 0], "-Y": [0, 1, 0],
  "-Z": [0, 0, 1], "+Z": [0, 0, -1],
};

/** Unit vector in TCP frame pointing from cutter tip UP along the shaft. */
export function cutterAxisUpLocal(axis = "+Z") {
  return AXIS_UP[axis] || AXIS_UP["+Z"];
}

/** Turn a Z-down work object 180 deg about X so Z points up while spanning the same corner. */
export function levelWobjFrame(frame, sy = 0) {
  const f = frame || IDENTITY_POSE;
  return qrot(f.q, [0, 0, 1])[2] >= 0 ? f : poseMul(f, { p: [0, sy, 0], q: [0, 1, 0, 0] });
}

/** Resolve world pose of the stock's local origin (0, 0, 0) for [0..sx]x[0..sy]x[0..sz]. */
export function resolveStockFrame(wobjFrame, size, align = "bottom-corner", offset = [0, 0, 0]) {
  const [sx, sy, sz] = size;
  const shift = {
    "top-corner": [0, 0, -sz],
    "top-center": [-sx / 2, -sy / 2, -sz],
    "bottom-center": [-sx / 2, -sy / 2, 0],
  }[align] || [0, 0, 0];
  return poseMul(levelWobjFrame(wobjFrame, sy), {
    p: [shift[0] + (Number(offset?.[0]) || 0), shift[1] + (Number(offset?.[1]) || 0), shift[2] + (Number(offset?.[2]) || 0)],
    q: [1, 0, 0, 0],
  });
}

export function resolveWobjStockFrame(wobjs, cfg) {
  const list = wobjs || [];
  const key = (cfg.wobjName || "").toLowerCase();
  const found = list.find((w) => w.name.toLowerCase() === key) || list[0];
  return resolveStockFrame(found?.frame || IDENTITY_POSE, cfg.size, cfg.align, cfg.offset);
}

const findWobj = (wobjs, name) => wobjs.find((w) => w.name.toLowerCase() === name) || null;

/** Build a 1D axis over [0, len], concentrating ~82% of vertices over [cutMin, cutMax] when narrow. */
export function buildAxis(len, count, cutMin, cutMax) {
  const coords = new Float32Array(count);
  const M = count - 1;
  let nL = 0, nMid = M, nR = 0, xA = 0, xB = len;

  if (cutMin < cutMax && (cutMax - cutMin) < 0.78 * len) {
    xA = cutMin <= 1 ? 0 : cutMin;
    xB = len - cutMax <= 1 ? len : cutMax;
    if (xA > 0 || xB < len) {
      nMid = Math.max(4, Math.round(M * 0.82));
      if (xA > 0 && xB < len) {
        nMid = Math.min(nMid, M - 4);
        const rem = M - nMid;
        nL = Math.max(2, Math.min(rem - 2, Math.round(rem * (xA / (xA + (len - xB))))));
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
  for (let i = 1; i < count - 1; i++) weights[i] = (coords[i + 1] - coords[i - 1]) * 0.5;

  const continuous = (v) => {
    if (!nL && !nR) return (v / len) * M;
    if (nL && v < xA) return (v / xA) * nL;
    if (v <= xB || !nR) return nL + ((v - xA) / (xB - xA)) * nMid;
    return nL + nMid + ((v - xB) / (len - xB)) * nR;
  };
  const map = (fn) => (v) => (v <= 0 ? 0 : v >= len ? count - 1 : clamp(fn(continuous(v)), 0, count - 1));
  return {
    coords, weights, denseStep: (xB - xA) / nMid,
    toFloor: map(Math.floor), toCeil: map(Math.ceil), toNearest: map(Math.round),
  };
}

/** Auto-detect stock block and cutter parameters from simulation metadata/paths. */
export function detectStockConfig(result) {
  const wobjs = result?.meta?.wobjs?.length
    ? result.meta.wobjs
    : (result?.wobjs?.length ? result.wobjs : [{ name: "wobj0", frame: IDENTITY_POSE }]);
  const c = result?.meta?.constants || {};
  const num = (k) => (typeof c[k] === "number" && Number.isFinite(c[k]) ? c[k] : null);

  let cutterType = "flat", cutterRadius = 6;
  if (num("ntoolr") > 0) cutterRadius = num("ntoolr");
  else if (num("nballr") > 0) { cutterRadius = num("nballr"); cutterType = "ball"; }
  else if (num("ncutterr") > 0) cutterRadius = num("ncutterr");
  else if (num("ntooldia") > 0) cutterRadius = num("ntooldia") / 2;
  else if (num("ncutterdia") > 0) cutterRadius = num("ncutterdia") / 2;

  const fluteLength = Math.max(5, num("nstickout") || num("nflutelen") || 50);
  const spindleRadius = Math.max(0, num("nspindler") ?? (num("nspindledia") > 0 ? num("nspindledia") / 2 : 40));

  let size, align, offset = [0, 0, 0], wobj = null;
  const [bx, by, bz] = [num("nblockx"), num("nblocky"), num("nblockz")];

  if (bx > 0 && by > 0 && bz > 0) {
    size = [bx, by, bz];
    wobj = findWobj(wobjs, "weps") || findWobj(wobjs, "wstock") || findWobj(wobjs, "wblock")
      || wobjs.find((w) => w.name !== "wobj0" && !/bowl|center/i.test(w.name))
      || wobjs.find((w) => w.name !== "wobj0") || wobjs[0];
    align = c.bcornerontop === true ? "top-corner" : "bottom-corner";
  } else {
    const segments = result?.segments || [], samples = result?.samples || [];
    const hasRealTool = segments.some((s) => s.tool && s.tool.name !== "tool0" && Math.hypot(...s.tool.tframe.p) > 1);
    const cuttingSegs = segments.filter(
      (s) => s.ok && (s.kind === "L" || s.kind === "C") && (!hasRealTool || s.tool?.name !== "tool0")
    );
    const counts = new Map();
    for (const seg of cuttingSegs) {
      const wn = seg.wobj?.name;
      if (wn && wn !== "wobj0") counts.set(wn, (counts.get(wn) || 0) + (seg.endIdx - seg.startIdx + 1));
    }
    const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    wobj = (best && findWobj(wobjs, best.toLowerCase())) || wobjs.find((w) => w.name !== "wobj0") || wobjs[0];

    const leveled = levelWobjFrame(wobj.frame, 0);
    const flipped = leveled !== (wobj.frame || IDENTITY_POSE);
    const wInv = poseInv(leveled), R = matFromQ(wInv.q), tp = wInv.p;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;

    for (const seg of cuttingSegs) {
      for (let i = seg.startIdx; i <= seg.endIdx; i++) {
        const s = samples[i];
        if (!s) continue;
        const [x, y, z] = s.p;
        const lx = R[0][0] * x + R[0][1] * y + R[0][2] * z + tp[0];
        const ly = R[1][0] * x + R[1][1] * y + R[1][2] * z + tp[1];
        const lz = R[2][0] * x + R[2][1] * y + R[2][2] * z + tp[2];
        if (lx < minX) minX = lx; if (lx > maxX) maxX = lx;
        if (ly < minY) minY = ly; if (ly > maxY) maxY = ly;
        if (lz < minZ) minZ = lz; if (lz > maxZ) maxZ = lz;
      }
    }

    if (Number.isFinite(minX)) {
      const padXY = Math.max(30, cutterRadius * 4);
      const sx = Math.max(100, Math.ceil(((maxX - minX) + 2 * padXY) / 10) * 10);
      const sy = Math.max(100, Math.ceil(((maxY - minY) + 2 * padXY) / 10) * 10);
      const topZ = (minZ < 0 && wobj.name !== "wobj0") ? 0 : Math.ceil(maxZ / 10) * 10;
      const sz = Math.max(40, Math.ceil((topZ - minZ + 20) / 10) * 10);
      size = [sx, sy, sz];
      align = "bottom-corner";
      offset = [Math.floor((minX - padXY) / 10) * 10, Math.floor((minY - padXY) / 10) * 10 + (flipped ? sy : 0), topZ - sz];
    } else {
      size = [400, 400, 150];
      align = "top-center";
    }
  }

  return {
    wobjName: wobj.name, frame: resolveStockFrame(wobj.frame, size, align, offset),
    size, align, offset, cutterType, cutterAxis: "+Z", cutterRadius,
    fluteLength, spindleRadius, spindleLength: 120, resolution: 360, detected: true,
  };
}

/** TCP-local collision probe points for the 90-deg side-mounted Fraese_mit_FTS head. */
export function buildSideMountProbes(tool, config) {
  const pTcp = tool?.tframe?.p, qTcp = tool?.tframe?.q;
  if (!pTcp || !qTcp) return null;
  const shaftDir = vnorm(qrot(qTcp, cutterAxisUpLocal(config.cutterAxis || "+Z")));
  if (Math.abs(shaftDir[2]) >= 0.5 || Math.hypot(pTcp[0], pTcp[1]) <= 30) return null;

  const uOut = [0, 0, 1];
  const uUp = vnorm(vsub(shaftDir, vscale(uOut, vdot(shaftDir, uOut))));
  const uSide = vnorm(vcross(uUp, uOut));
  const fluteLen = Math.max(Math.max(0.25, config.cutterRadius || 6), config.fluteLength || 50);
  const zSpindle = Math.max(80, pTcp[2]);
  const ftsH = Math.min(57, Math.max(20, zSpindle - 65));
  const housingH = Math.max(60, (zSpindle + 59) - ftsH);
  const pSide = vdot(pTcp, uSide);
  const hBotUp = vdot(vadd(pTcp, vscale(shaftDir, fluteLen + 30)), uUp);

  const qInv = qconj(qTcp), coords = [];
  const pushFlange = (pt) => { const l = qrot(qInv, vsub(pt, pTcp)); coords.push(l[0], l[1], l[2]); };
  const boxPt = (ds, sUp, zOut) => vadd(vscale(uSide, pSide + ds), vadd(vscale(uUp, hBotUp + sUp), vscale(uOut, zOut)));
  const pushRing = (r, zs) => {
    for (const z of zs) for (let k = 0; k < 6; k++) pushFlange([r * Math.cos((k * Math.PI) / 3), r * Math.sin((k * Math.PI) / 3), z]);
  };

  for (const ds of [-50, 0, 50]) for (const zOut of [ftsH, zSpindle, ftsH + housingH]) pushFlange(boxPt(ds, 0, zOut));
  for (const sUp of [90, 183]) for (const ds of [-50, 50]) for (const zOut of [ftsH, ftsH + housingH]) pushFlange(boxPt(ds, sUp, zOut));
  pushRing(50, [0, ftsH]);
  for (const sUp of [-25, 25]) for (const zOut of [ftsH - 33, ftsH]) {
    pushFlange(vadd(vscale(uSide, 76), vadd(vscale(uUp, sUp), vscale(uOut, zOut))));
  }
  pushRing(60, [-85, -130]);
  return new Float32Array(coords);
}
