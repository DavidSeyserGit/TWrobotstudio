#!/usr/bin/env node
/**
 * Headless CLI bridge to the offline IRB 2400-16 simulator (frontend/js/sim/).
 *
 * Reads a JSON request from stdin and writes a JSON simulation report to stdout.
 */

import { IRB2400_16 } from "../frontend/js/sim/kinematics.js";
import { IDENTITY_POSE } from "../frontend/js/sim/math.js";
import { listProcs, simulateProgram } from "../frontend/js/sim/rapidInterp.js";
import { StockSimulation, detectStockConfig, resolveStockFrame } from "../frontend/js/sim/stock.js";

function formatDuration(sec) {
  if (!Number.isFinite(sec)) return "0.0 s";
  if (sec < 60) return `${sec.toFixed(1)} s`;
  const total = Math.round(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const ss = String(total % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

function sampleLocation(result, sampleIdx) {
  if (sampleIdx < 0 || !result.samples[sampleIdx]) return null;
  const sample = result.samples[sampleIdx];
  const seg = sample.seg >= 0 ? result.segments[sample.seg] : null;
  return {
    sample: sampleIdx,
    timeSec: Number(sample.t.toFixed(2)),
    module: seg?.loc?.module || null,
    line: seg?.loc?.line || null,
    instruction: seg ? `${seg.kind} ${seg.label || ""}`.trim() : null,
  };
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  const raw = await readStdin();
  const req = raw.trim() ? JSON.parse(raw) : {};
  const sources = Array.isArray(req.sources) ? req.sources : [];
  if (!sources.length) {
    throw new Error("sources must be a non-empty array of { module, content }");
  }

  const allProcs = [];
  for (const src of sources) {
    for (const p of listProcs(src.content || "")) {
      allProcs.push({ module: src.module, name: p.name, line: p.line });
    }
  }
  const procNames = allProcs.map((p) => p.name);
  let entry = req.entry || null;
  if (!entry) {
    entry = procNames.find((n) => n.toLowerCase() === "main") || procNames[0] || "main";
  }

  const startJoints = Array.isArray(req.startJoints) && req.startJoints.length === 6
    ? req.startJoints.map(Number)
    : [0, 0, 0, 0, 30, 0];

  const t0 = performance.now();
  const result = simulateProgram({
    sources,
    entry,
    model: IRB2400_16,
    startJoints,
  });
  const simMs = performance.now() - t0;

  const errorCount = result.issues.filter((i) => i.severity === "error").length;
  const warningCount = result.issues.filter((i) => i.severity === "warning").length;
  const infoCount = result.issues.filter((i) => i.severity === "info").length;
  const moves = result.segments.filter((s) => s.kind !== "Wait").length;

  // Joint ranges, peak speeds, and wrist singularity margin (|J5|).
  const jMin = Array(6).fill(Infinity);
  const jMax = Array(6).fill(-Infinity);
  const jPeakSpeed = Array(6).fill(0);
  let minAbsJ5 = Infinity;
  let hasMotionJ5 = false;

  const samples = result.samples;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    const seg = s.seg >= 0 ? result.segments[s.seg] : null;
    for (let k = 0; k < 6; k++) {
      const v = s.j[k];
      if (v < jMin[k]) jMin[k] = v;
      if (v > jMax[k]) jMax[k] = v;
    }
    if (seg && seg.kind !== "AbsJ" && seg.kind !== "Wait") {
      hasMotionJ5 = true;
      const abs5 = Math.abs(s.j[4]);
      if (abs5 < minAbsJ5) minAbsJ5 = abs5;
    }
    if (i > 0) {
      const dt = s.t - samples[i - 1].t;
      if (dt > 1e-4) {
        for (let k = 0; k < 6; k++) {
          const spd = Math.abs(s.j[k] - samples[i - 1].j[k]) / dt;
          if (spd > jPeakSpeed[k]) jPeakSpeed[k] = spd;
        }
      }
    }
  }

  const jointRanges = {};
  for (let k = 0; k < 6; k++) {
    const [lo, hi] = IRB2400_16.limits[k];
    const mn = Number.isFinite(jMin[k]) ? Number(jMin[k].toFixed(2)) : null;
    const mx = Number.isFinite(jMax[k]) ? Number(jMax[k].toFixed(2)) : null;
    jointRanges[`J${k + 1}`] = {
      min: mn,
      max: mx,
      limit: [lo, hi],
      nearLimit: mn !== null && mx !== null ? (mn - lo < 5 || hi - mx < 5) : false,
      peakSpeedDegPerSec: Number(jPeakSpeed[k].toFixed(1)),
      maxSpeedDegPerSec: IRB2400_16.maxSpeed[k],
    };
  }

  let stockReport = null;
  if (req.checkStock !== false && samples.length > 1) {
    const tStock = performance.now();
    const cfg = detectStockConfig(result);
    const ov = req.stockOverrides || {};
    if (ov.wobjName) cfg.wobjName = String(ov.wobjName);
    if (ov.align) cfg.align = String(ov.align);
    if (Array.isArray(ov.size) && ov.size.length === 3) cfg.size = ov.size.map(Number);
    if (Array.isArray(ov.offset) && ov.offset.length === 3) cfg.offset = ov.offset.map(Number);
    if (ov.cutterType === "ball" || ov.cutterType === "flat") cfg.cutterType = ov.cutterType;
    if (ov.cutterAxis) cfg.cutterAxis = String(ov.cutterAxis);
    if (typeof ov.cutterRadius === "number" && ov.cutterRadius > 0) cfg.cutterRadius = ov.cutterRadius;
    if (typeof ov.fluteLength === "number" && ov.fluteLength > 0) cfg.fluteLength = ov.fluteLength;
    if (typeof ov.spindleRadius === "number" && ov.spindleRadius >= 0) cfg.spindleRadius = ov.spindleRadius;
    if (typeof ov.resolution === "number" && ov.resolution >= 40) cfg.resolution = ov.resolution;

    const wobjs = result.meta?.wobjs || [];
    const foundWobj = wobjs.find((w) => w.name.toLowerCase() === (cfg.wobjName || "").toLowerCase()) || wobjs[0];
    cfg.frame = resolveStockFrame(foundWobj?.frame || IDENTITY_POSE, cfg.size, cfg.align, cfg.offset);

    const stock = new StockSimulation(result, cfg);
    stock.seekTo(samples.length - 1);
    const st = stock.stats();
    stock.dispose();

    stockReport = {
      wobjName: cfg.wobjName,
      align: cfg.align,
      size: cfg.size,
      cutterType: cfg.cutterType,
      cutterAxis: cfg.cutterAxis || "+Z",
      cutterRadius: cfg.cutterRadius,
      fluteLength: cfg.fluteLength,
      spindleRadius: cfg.spindleRadius,
      removedPct: Number(st.removedPct.toFixed(2)),
      removedCm3: Number((st.removedMm3 / 1000).toFixed(1)),
      collisionCells: st.collisionCells,
      firstCollision: sampleLocation(result, st.collisionSample),
      rapidCells: st.rapidCells,
      firstRapidHit: sampleLocation(result, st.rapidSample),
      computeMs: Math.round(performance.now() - tStock),
    };
  }

  const ok = errorCount === 0
    && (!stockReport || (stockReport.collisionCells === 0 && stockReport.rapidCells === 0));

  const out = {
    ok,
    model: IRB2400_16.name,
    entry,
    procs: allProcs,
    moves,
    samples: samples.length,
    durationSec: Number(result.duration.toFixed(2)),
    durationFormatted: formatDuration(result.duration),
    computeMs: Math.round(simMs),
    errorCount,
    warningCount,
    infoCount,
    issues: result.issues,
    jointRanges,
    minAbsJ5Deg: hasMotionJ5 && Number.isFinite(minAbsJ5) ? Number(minAbsJ5.toFixed(2)) : null,
    wobjs: result.meta?.wobjs || [],
    constants: result.meta?.constants || {},
    stock: stockReport,
  };
  process.stdout.write(JSON.stringify(out));
}

main().catch((err) => {
  process.stderr.write(String(err?.stack || err) + "\n");
  process.exit(1);
});
