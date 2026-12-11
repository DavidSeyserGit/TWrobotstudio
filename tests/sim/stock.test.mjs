import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { IDENTITY_POSE, qaxis, qmul } from "../../frontend/js/sim/math.js";
import { simulateProgram } from "../../frontend/js/sim/rapidInterp.js";
import {
  CELL_COLLISION,
  CELL_CUT,
  CELL_RAPID,
  StockSimulation,
  detectStockConfig,
} from "../../frontend/js/sim/stock.js";

function makeSyntheticResult(samples, segKind = "L") {
  return {
    samples: samples.map((s, idx) => ({
      t: idx * 0.1,
      j: [0, 0, 0, 0, 90, 0],
      p: s.p,
      a: s.a || [0, 0, 1],
      seg: idx === 0 ? -1 : 0,
    })),
    segments: [
      {
        kind: segKind,
        ok: true,
        tool: { name: "tSpindle", robhold: true, tframe: { p: [0, 0, 200], q: [1, 0, 0, 0] } },
        wobj: { name: "wobj0", frame: IDENTITY_POSE },
        startIdx: 0,
        endIdx: samples.length - 1,
      },
    ],
    wobjs: [{ name: "wobj0", frame: IDENTITY_POSE }],
    meta: { wobjs: [{ name: "wobj0", frame: IDENTITY_POSE }], constants: {} },
  };
}

function makeConfig(overrides = {}) {
  return {
    wobjName: "wobj0",
    frame: IDENTITY_POSE,
    size: [100, 100, 50],
    align: "bottom-corner",
    offset: [0, 0, 0],
    cutterType: "flat",
    cutterRadius: 10,
    fluteLength: 50,
    spindleRadius: 0,
    spindleLength: 120,
    resolution: 101,
    ...overrides,
  };
}

function heightAt(stock, x, y) {
  return stock.heightAt(x, y);
}

function flagAt(stock, x, y) {
  return stock.flagAt(x, y);
}

test("vertical flat end mill cuts exact floor inside radius and leaves outside untouched", () => {
  const res = makeSyntheticResult([
    { p: [50, 50, 60] },
    { p: [50, 50, 35] },
  ]);
  const stock = new StockSimulation(res, makeConfig({ cutterType: "flat", cutterRadius: 10 }));
  stock.seekTo(1);
  assert.ok(Math.abs(heightAt(stock, 50, 50) - 35) < 1e-4);
  assert.ok(Math.abs(heightAt(stock, 58, 50) - 35) < 1e-4);
  assert.ok(Math.abs(heightAt(stock, 62, 50) - 50) < 1e-4);
  assert.equal(flagAt(stock, 50, 50) & CELL_CUT, CELL_CUT);
});

test("tilted 6-axis flat end mill at 30 deg cuts slanted plane without outer gouging", () => {
  const th = (30 * Math.PI) / 180;
  const a = [Math.sin(th), 0, Math.cos(th)]; // tilted toward +X
  const res = makeSyntheticResult([
    { p: [50, 50, 60], a },
    { p: [50, 50, 30], a },
  ]);
  const stock = new StockSimulation(res, makeConfig({ cutterType: "flat", cutterRadius: 10, fluteLength: 40 }));
  stock.seekTo(1);

  // At tip (50, 50), height must be 30.
  assert.ok(Math.abs(heightAt(stock, 50, 50) - 30) < 0.05);
  // Toward -X on the flat end disk: evaluate at the actual nearest grid vertex.
  const vxMinus = stock.xs[stock.xAxis.toNearest(44)];
  const hMinus = heightAt(stock, 44, 50);
  const expectedMinus = 30 - (vxMinus - 50) * Math.tan(th);
  assert.ok(Math.abs(hMinus - expectedMinus) < 0.05, `hMinus=${hMinus} vs ${expectedMinus}`);

  // On +X side: evaluate at the actual nearest grid vertex.
  const vxPlus = stock.xs[stock.xAxis.toNearest(56)];
  const hPlus = heightAt(stock, 56, 50);
  const expectedPlus = 30 - (vxPlus - 50) * Math.tan(th);
  assert.ok(Math.abs(hPlus - expectedPlus) < 0.05, `hPlus=${hPlus} vs ${expectedPlus}`);

  // Outside the outer contact edge (x = 38, rx = -12), must stay untouched at 50 mm.
  assert.equal(heightAt(stock, 38, 50), 50);
});

test("ball-nose cutter carves hemispherical bottom profile", () => {
  const R = 10;
  const res = makeSyntheticResult([
    { p: [50, 50, 60] },
    { p: [50, 50, 30] },
  ]);
  const stock = new StockSimulation(res, makeConfig({ cutterType: "ball", cutterRadius: R }));
  stock.seekTo(1);
  assert.ok(Math.abs(heightAt(stock, 50, 50) - 30) < 1e-4);
  const r = 6;
  const vx = stock.xs[stock.xAxis.toNearest(50 + r)];
  const vy = stock.ys[stock.yAxis.toNearest(50)];
  const rv = Math.hypot(vx - 50, vy - 50);
  const expected = 30 + R - Math.sqrt(R * R - rv * rv);
  assert.ok(Math.abs(heightAt(stock, 50 + r, 50) - expected) < 0.02);
  assert.equal(heightAt(stock, 62, 50), 50);
});

test("spindle nose collision flags CELL_COLLISION without lowering heights", () => {
  const res = makeSyntheticResult([
    { p: [50, 50, 60] },
    { p: [50, 50, 20] },
  ]);
  const stock = new StockSimulation(
    res,
    makeConfig({ cutterRadius: 6, fluteLength: 15, spindleRadius: 25, spindleLength: 80 })
  );
  stock.seekTo(1);
  const stats = stock.stats();
  assert.ok(stats.collisionCells > 0);
  assert.equal(stats.collisionSample, 1);
  // Outside cutter (R=6) at x=65 (distance 15 < spindleR=25), stock remains at 50 mm and flagged.
  assert.equal(heightAt(stock, 65, 50), 50);
  assert.ok((flagAt(stock, 65, 50) & CELL_COLLISION) !== 0);
});

test("rapid MoveJ cut sets CELL_RAPID", () => {
  const res = makeSyntheticResult(
    [
      { p: [20, 50, 40] },
      { p: [80, 50, 40] },
    ],
    "J"
  );
  const stock = new StockSimulation(res, makeConfig({ cutterRadius: 6 }));
  stock.seekTo(1);
  const stats = stock.stats();
  assert.ok(stats.rapidCells > 0);
  assert.equal(stats.rapidSample, 1);
  assert.ok((flagAt(stock, 50, 50) & CELL_RAPID) !== 0);
});

test("backward scrubbing via checkpoints reproduces identical heights and volume", () => {
  const pts = [];
  for (let i = 0; i <= 700; i++) {
    pts.push({ p: [20 + (i / 700) * 60, 50, 35] });
  }
  const res = makeSyntheticResult(pts);
  const cfg = makeConfig({ cutterRadius: 8 });

  const forward = new StockSimulation(res, cfg);
  forward.seekTo(350);
  const expectedHeights = forward.heights.slice();
  const expectedStats = forward.stats();

  const scrub = new StockSimulation(res, cfg);
  scrub.seekTo(700);
  scrub.seekTo(350);

  assert.equal(scrub.stats().sampleIdx, 350);
  assert.ok(Math.abs(scrub.stats().removedMm3 - expectedStats.removedMm3) < 1e-3);
  for (let k = 0; k < expectedHeights.length; k++) {
    assert.ok(Math.abs(scrub.heights[k] - expectedHeights[k]) < 1e-4);
  }
});

test("BowlMill6Axis.mod auto-detects EPS block and carves accurate bowl cleanly", () => {
  const src = fs.readFileSync(new URL("../../programs/BowlMill6Axis.mod", import.meta.url), "utf8");
  const calib = fs.readFileSync(new URL("../../programs/CalibData.mod", import.meta.url), "utf8");
  const res = simulateProgram({
    sources: [{ module: "MainModule", content: src }, { module: "CalibData", content: calib }],
    entry: "main",
  });
  assert.deepEqual(res.issues, []);
  const cfg = detectStockConfig(res);
  const c = res.meta.constants;

  assert.equal(cfg.wobjName, "wEPS");
  assert.deepEqual(cfg.size, [c.nblockx, c.nblocky, c.nblockz]);
  assert.equal(cfg.align, c.bcornerontop ? "top-corner" : "bottom-corner");
  assert.equal(cfg.cutterType, "flat");
  assert.equal(cfg.cutterRadius, c.ntoolr);
  assert.equal(cfg.fluteLength, c.nstickout);
  assert.equal(cfg.spindleRadius, c.nspindler);

  const stock = new StockSimulation(res, cfg);
  const t0 = performance.now();
  stock.seekTo(res.samples.length - 1);
  const elapsedMs = performance.now() - t0;

  assert.ok(elapsedMs < 1500, `Expected < 1500 ms carve time, got ${elapsedMs.toFixed(0)} ms`);
  if (!c.naircut) {
    const cx = c.nblockx / 2;
    const cy = c.nblocky / 2;
    assert.ok(Math.abs(heightAt(stock, cx, cy) - (c.nblockz - c.nbowldepth)) <= 1.0);
    const r45 = c.nbowlr * Math.SQRT1_2;
    const expected45 = c.nblockz - c.nbowldepth * Math.SQRT1_2;
    assert.ok(Math.abs(heightAt(stock, cx + r45, cy) - expected45) <= 2.0);
    assert.equal(heightAt(stock, 0, 0), c.nblockz);
    assert.equal(heightAt(stock, c.nblockx, c.nblocky), c.nblockz);

    const stats = stock.stats();
    const removedCm3 = stats.removedMm3 / 1000;
    const expectedCm3 = (2 / 3) * Math.PI * c.nbowlr * c.nbowlr * c.nbowldepth / 1000;
    assert.ok(Math.abs(removedCm3 - expectedCm3) / expectedCm3 <= 0.08, `removedCm3=${removedCm3} vs ${expectedCm3}`);
    assert.equal(stats.collisionCells, 0);
    assert.equal(stats.rapidCells, 0);

    // Confirm all 6 axes participate cleanly with J5 clear of wrist singularity.
    const cuttingSamples = res.samples.filter((s) => s.seg > 0 && res.segments[s.seg]?.kind !== "AbsJ");
    let minAbsJ5 = Infinity;
    const ranges = [3, 4, 5].map((axis) => {
      let lo = Infinity, hi = -Infinity;
      for (const s of cuttingSamples) {
        const v = s.j[axis];
        if (v < lo) lo = v;
        if (v > hi) hi = v;
        if (axis === 4) minAbsJ5 = Math.min(minAbsJ5, Math.abs(v));
      }
      return hi - lo;
    });
    for (const [idx, span] of ranges.entries()) {
      assert.ok(span > 30, `Expected J${idx + 4} range > 30 deg, got ${span.toFixed(1)}`);
    }
    assert.ok(minAbsJ5 >= 15, `Expected |J5| >= 15 deg across cuts, got ${minAbsJ5.toFixed(1)}`);
  }
});

test("cutterAxis '+X' on 90-deg mounted tool cuts identically to rotated '+Z' tool", () => {
  const qZ = [0, 0, 1, 0]; // tool +Z points down (-Z world)
  const s = Math.SQRT1_2;
  const qX = [s, 0, s, 0]; // Ry(+90): tool +X points down (-Z world)

  const makeWithQ = (q) => ({
    samples: [
      { t: 0, j: [0, 0, 0, 0, 0, 0], p: [50, 50, 60], q, seg: -1 },
      { t: 0.1, j: [0, 0, 0, 0, 0, 0], p: [50, 50, 32], q, seg: 0 },
      { t: 0.2, j: [0, 0, 0, 0, 0, 0], p: [70, 50, 32], q, seg: 0 },
    ],
    segments: [
      {
        kind: "L",
        ok: true,
        tool: { name: "tSpindle", robhold: true, tframe: { p: [158, 0, 122], q: [1, 0, 0, 0] } },
        wobj: { name: "wobj0", frame: IDENTITY_POSE },
        startIdx: 0,
        endIdx: 2,
      },
    ],
    wobjs: [{ name: "wobj0", frame: IDENTITY_POSE }],
    meta: { wobjs: [{ name: "wobj0", frame: IDENTITY_POSE }], constants: {} },
  });

  const stockZ = new StockSimulation(makeWithQ(qZ), makeConfig({ cutterAxis: "+Z", cutterRadius: 8 }));
  const stockX = new StockSimulation(makeWithQ(qX), makeConfig({ cutterAxis: "+X", cutterRadius: 8 }));
  stockZ.seekTo(2);
  stockX.seekTo(2);

  assert.ok(Math.abs(heightAt(stockX, 60, 50) - 32) < 1e-4);
  assert.ok(Math.abs(stockX.stats().removedMm3 - stockZ.stats().removedMm3) < 1e-3);
  for (let i = 0; i < stockZ.heights.length; i++) {
    assert.ok(Math.abs(stockX.heights[i] - stockZ.heights[i]) < 1e-4);
  }
});

test("side-mounted Fraese_mit_FTS detects clamp/wrist collision when tilted into block and clears when horizontal", () => {
  const s = Math.SQRT1_2;
  const sideTool = { name: "tSpindle", robhold: true, tframe: { p: [158, 0, 122], q: [s, 0, s, 0] } };
  const qBase = [0, 0, 1, 0]; // tool +Z down, flange/wrist extending toward +X and +Z above tip

  const makeSideResult = (q) => ({
    samples: [
      { t: 0, j: [0, 0, 0, 0, 0, 0], p: [150, 200, 120], q, seg: -1 },
      { t: 0.1, j: [0, 0, 0, 0, 0, 0], p: [150, 200, 90], q, seg: 0 },
      { t: 0.2, j: [0, 0, 0, 0, 0, 0], p: [160, 200, 90], q, seg: 0 },
    ],
    segments: [
      {
        kind: "L",
        ok: true,
        tool: sideTool,
        wobj: { name: "wobj0", frame: IDENTITY_POSE },
        startIdx: 0,
        endIdx: 2,
      },
    ],
    wobjs: [{ name: "wobj0", frame: IDENTITY_POSE }],
    meta: { wobjs: [{ name: "wobj0", frame: IDENTITY_POSE }], constants: {} },
  });

  const cfg = makeConfig({
    size: [400, 400, 100],
    cutterRadius: 6,
    fluteLength: 50,
    spindleRadius: 40,
    resolution: 120,
  });

  // Tilt -45 deg around world +Y dips the FTS/wrist into the block at x > 150.
  const qDip = qmul(qaxis([0, 1, 0], (-45 * Math.PI) / 180), qBase);
  const stockDip = new StockSimulation(makeSideResult(qDip), cfg);
  stockDip.seekTo(2);
  const dipStats = stockDip.stats();
  assert.ok(dipStats.collisionSample >= 0, "Expected collisionSample when side-mount wrist dips into stock");
  assert.ok(dipStats.collisionCells > 0, "Expected collisionCells > 0 when side-mount wrist dips into stock");

  // Tilt 25 deg around world +X keeps the flange horizontal and head clear above the block.
  const qHoriz = qmul(qaxis([1, 0, 0], (25 * Math.PI) / 180), qBase);
  const stockClear = new StockSimulation(makeSideResult(qHoriz), cfg);
  stockClear.seekTo(2);
  assert.equal(stockClear.stats().collisionCells, 0);
});
