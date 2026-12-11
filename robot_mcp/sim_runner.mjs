#!/usr/bin/env node
/** Headless Node CLI bridge to the offline IRB 2400-16 simulator (stdin/stdout JSON). */

import { IRB2400_16 } from "../frontend/js/sim/kinematics.js";
import { listProcs, simulateProgram } from "../frontend/js/sim/rapidInterp.js";
import { StockSimulation, detectStockConfig, resolveWobjStockFrame } from "../frontend/js/sim/stock.js";

function formatDuration(sec) {
  if (!Number.isFinite(sec)) return "0.0 s";
  if (sec < 60) return `${sec.toFixed(1)} s`;
  const total = Math.round(sec);
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60);
  const ss = String(total % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

function sampleLocation(result, idx) {
  const sample = idx >= 0 ? result.samples[idx] : null;
  if (!sample) return null;
  const seg = sample.seg >= 0 ? result.segments[sample.seg] : null;
  return {
    sample: idx, timeSec: Number(sample.t.toFixed(2)),
    module: seg?.loc?.module || null, line: seg?.loc?.line || null,
    instruction: seg ? `${seg.kind} ${seg.label || ""}`.trim() : null,
  };
}

async function main() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  const raw = Buffer.concat(chunks).toString("utf8");
  const req = raw.trim() ? JSON.parse(raw) : {};
  const sources = Array.isArray(req.sources) ? req.sources : [];
  if (!sources.length) throw new Error("sources must be a non-empty array of { module, content }");

  const procs = sources.flatMap((src) => listProcs(src.content || "").map((p) => ({ module: src.module, name: p.name, line: p.line })));
  const entry = req.entry || procs.find((p) => p.name.toLowerCase() === "main")?.name || procs[0]?.name || "main";
  const startJoints = Array.isArray(req.startJoints) && req.startJoints.length === 6 ? req.startJoints.map(Number) : [0, 0, 0, 0, 30, 0];

  const t0 = performance.now();
  const result = simulateProgram({ sources, entry, model: IRB2400_16, startJoints });
  const computeMs = Math.round(performance.now() - t0);

  const countSev = (sev) => result.issues.filter((i) => i.severity === sev).length;
  const errorCount = countSev("error"), warningCount = countSev("warning"), infoCount = countSev("info");
  const moves = result.segments.filter((s) => s.kind !== "Wait").length;

  const jMin = Array(6).fill(Infinity), jMax = Array(6).fill(-Infinity), jPeak = Array(6).fill(0);
  let minAbsJ5 = Infinity, hasMotionJ5 = false;
  const samples = result.samples;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i], seg = s.seg >= 0 ? result.segments[s.seg] : null;
    for (let k = 0; k < 6; k++) {
      if (s.j[k] < jMin[k]) jMin[k] = s.j[k];
      if (s.j[k] > jMax[k]) jMax[k] = s.j[k];
    }
    if (seg && seg.kind !== "AbsJ" && seg.kind !== "Wait") {
      hasMotionJ5 = true;
      minAbsJ5 = Math.min(minAbsJ5, Math.abs(s.j[4]));
    }
    const dt = i > 0 ? s.t - samples[i - 1].t : 0;
    if (dt > 1e-4) {
      for (let k = 0; k < 6; k++) jPeak[k] = Math.max(jPeak[k], Math.abs(s.j[k] - samples[i - 1].j[k]) / dt);
    }
  }

  const jointRanges = Object.fromEntries(IRB2400_16.limits.map(([lo, hi], k) => {
    const mn = Number.isFinite(jMin[k]) ? Number(jMin[k].toFixed(2)) : null;
    const mx = Number.isFinite(jMax[k]) ? Number(jMax[k].toFixed(2)) : null;
    return [`J${k + 1}`, {
      min: mn, max: mx, limit: [lo, hi],
      nearLimit: mn !== null && mx !== null && (mn - lo < 5 || hi - mx < 5),
      peakSpeedDegPerSec: Number(jPeak[k].toFixed(1)), maxSpeedDegPerSec: IRB2400_16.maxSpeed[k],
    }];
  }));

  let stock = null;
  if (req.checkStock !== false && samples.length > 1) {
    const tStock = performance.now();
    const cfg = detectStockConfig(result);
    const ov = req.stockOverrides || {};
    for (const k of ["wobjName", "align", "cutterAxis"]) if (ov[k]) cfg[k] = String(ov[k]);
    for (const k of ["size", "offset"]) if (Array.isArray(ov[k]) && ov[k].length === 3) cfg[k] = ov[k].map(Number);
    if (ov.cutterType === "ball" || ov.cutterType === "flat") cfg.cutterType = ov.cutterType;
    if (typeof ov.cutterRadius === "number" && ov.cutterRadius > 0) cfg.cutterRadius = ov.cutterRadius;
    if (typeof ov.fluteLength === "number" && ov.fluteLength > 0) cfg.fluteLength = ov.fluteLength;
    if (typeof ov.spindleRadius === "number" && ov.spindleRadius >= 0) cfg.spindleRadius = ov.spindleRadius;
    if (typeof ov.resolution === "number" && ov.resolution >= 40) cfg.resolution = ov.resolution;
    cfg.frame = resolveWobjStockFrame(result.meta?.wobjs, cfg);

    const sim = new StockSimulation(result, cfg);
    sim.seekTo(samples.length - 1);
    const st = sim.stats();
    sim.dispose();
    stock = {
      wobjName: cfg.wobjName, align: cfg.align, size: cfg.size,
      cutterType: cfg.cutterType, cutterAxis: cfg.cutterAxis || "+Z",
      cutterRadius: cfg.cutterRadius, fluteLength: cfg.fluteLength, spindleRadius: cfg.spindleRadius,
      removedPct: Number(st.removedPct.toFixed(2)), removedCm3: Number((st.removedMm3 / 1000).toFixed(1)),
      collisionCells: st.collisionCells, firstCollision: sampleLocation(result, st.collisionSample),
      rapidCells: st.rapidCells, firstRapidHit: sampleLocation(result, st.rapidSample),
      computeMs: Math.round(performance.now() - tStock),
    };
  }

  process.stdout.write(JSON.stringify({
    ok: errorCount === 0 && (!stock || (stock.collisionCells === 0 && stock.rapidCells === 0)),
    model: IRB2400_16.name, entry, procs, moves, samples: samples.length,
    durationSec: Number(result.duration.toFixed(2)), durationFormatted: formatDuration(result.duration),
    computeMs, errorCount, warningCount, infoCount, issues: result.issues, jointRanges,
    minAbsJ5Deg: hasMotionJ5 && Number.isFinite(minAbsJ5) ? Number(minAbsJ5.toFixed(2)) : null,
    wobjs: result.meta?.wobjs || [], constants: result.meta?.constants || {}, stock,
  }));
}

main().catch((err) => { process.stderr.write(`${err?.stack || err}\n`); process.exit(1); });
