import { test } from "node:test";
import assert from "node:assert/strict";
import { simulateProgram, listProcs } from "../../frontend/js/sim/rapidInterp.js";
import { parseModule } from "../../frontend/js/sim/rapidParser.js";

const MOD = `MODULE MainModule
  ! Pick and place demo
  CONST jointtarget jHome := [[0,0,0,0,30,0],[9E9,9E9,9E9,9E9,9E9,9E9]];
  PERS tooldata tGripper := [TRUE,[[0,0,150],[1,0,0,0]],[2,[0,0,50],[1,0,0,0],0,0,0]];
  TASK PERS wobjdata wTable := [FALSE,TRUE,"",[[800,-200,500],[1,0,0,0]],[[0,0,0],[1,0,0,0]]];
  CONST robtarget pPick := [[100,100,0],[0,0,1,0],[-1,0,-1,0],[9E9,9E9,9E9,9E9,9E9,9E9]];
  CONST robtarget pPlace := [[100,400,0],[0,0,1,0],[0,0,-1,0],[9E9,9E9,9E9,9E9,9E9,9E9]];
  VAR num nCount := 0;
  CONST robtarget pFar := [[5000,0,0],[0,0,1,0],[0,0,0,0],[9E9,9E9,9E9,9E9,9E9,9E9]];

  PROC main()
    MoveAbsJ jHome, v1000, fine, tool0;
    FOR i FROM 1 TO 3 DO
      PickPlace i * 10;
      Incr nCount;
    ENDFOR
    IF nCount = 3 THEN
      MoveC Offs(pPlace,50,50,0), Offs(pPlace,100,0,0), v200, z10, tGripper\\WObj:=wTable;
    ENDIF
    WaitTime 0.5;
    SetDO doGrip, 1;
    MoveJ pFar, v500, fine, tGripper\\WObj:=wTable;
  ENDPROC

  PROC PickPlace(num dz)
    MoveJ Offs(pPick,0,0,100+dz), v1000, z50, tGripper\\WObj:=wTable;
    MoveL pPick, v200, fine, tGripper\\WObj:=wTable;
    MoveL RelTool(pPlace,0,0,-50\\Rz:=30), v500, z10, tGripper\\WObj:=wTable;
  ENDPROC
ENDMODULE`;

test("parser handles a typical module without errors", () => {
  const { module, errors } = parseModule(MOD);
  assert.deepEqual(errors, []);
  assert.equal(module.routines.length, 2);
  assert.deepEqual(listProcs(MOD).map((p) => p.name), ["main"]);
});

test("simulation follows calls, loops and flags unreachable target", () => {
  const r = simulateProgram({ sources: [{ module: "MainModule", content: MOD }], entry: "main" });
  const kinds = r.segments.map((s) => s.kind).join(" ");
  assert.equal(kinds, "AbsJ J L L J L L J L L C Wait J");
  assert.ok(r.duration > 1);
  const far = r.issues.find((i) => /pFar is out of reach/.test(i.message));
  assert.ok(far, JSON.stringify(r.issues, null, 1));
  assert.equal(far.line, 22);
  assert.ok(r.events.some((e) => /SetDO doGrip/.test(e.text)));
  const errors = r.issues.filter((i) => i.severity === "error");
  assert.equal(errors.length, 1, JSON.stringify(errors, null, 1));
  // MoveL to pPick ends exactly at wobj + target, with gripper TCP
  const seg = r.segments[2];
  const p = r.samples[seg.endIdx].p;
  assert.ok(Math.abs(p[0] - 900) < 1e-6 && Math.abs(p[1] + 100) < 1e-6 && Math.abs(p[2] - 500) < 1e-6, String(p));
});

test("MoveC passes through CirPoint", () => {
  const r = simulateProgram({ sources: [{ module: "MainModule", content: MOD }], entry: "main" });
  const seg = r.segments.find((s) => s.kind === "C");
  const cir = r.targets.find((t) => t.role === "cir").pose.p;
  let best = Infinity;
  for (let i = seg.startIdx; i <= seg.endIdx; i++) {
    const p = r.samples[i].p;
    best = Math.min(best, Math.hypot(p[0] - cir[0], p[1] - cir[1], p[2] - cir[2]));
  }
  assert.ok(best < 3, `closest ${best}`);
});

test("syntax errors are reported with line numbers and don't stop simulation", () => {
  const src = `MODULE M
  PROC main()
    MoveJ [[900,0,800],[0,0,1,0],[0,0,0,0],[9E9,9E9,9E9,9E9,9E9,9E9]], v100, fine, tool0;
    MoveL ,, garbage;
    MoveL [[900,200,800],[0,0,1,0],[0,0,0,0],[9E9,9E9,9E9,9E9,9E9,9E9]], v100, fine, tool0;
  ENDPROC
ENDMODULE`;
  const r = simulateProgram({ sources: [{ module: "M", content: src }], entry: "main" });
  assert.ok(r.issues.some((i) => i.severity === "error" && i.line === 4 && /Syntax/.test(i.message)));
  assert.equal(r.segments.length, 2);
});

test("WHILE TRUE runs once and step limits protect against endless loops", () => {
  const src = `MODULE M
  VAR num n := 0;
  PROC main()
    WHILE TRUE DO
      MoveJ [[900,0,800],[0,0,1,0],[0,0,0,0],[9E9,9E9,9E9,9E9,9E9,9E9]], v100, fine, tool0;
    ENDWHILE
    WHILE n >= 0 DO
      n := n + 1;
    ENDWHILE
  ENDPROC
ENDMODULE`;
  const r = simulateProgram({ sources: [{ module: "M", content: src }], entry: "main" });
  assert.equal(r.segments.length, 1);
  assert.ok(r.issues.some((i) => /capped/.test(i.message)));
});
