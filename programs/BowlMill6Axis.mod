MODULE MainModule

  ! ---- EPS block (mm) ----------------------------------------------------
  ! wEPS: origin at a corner of the block, X and Y along the block edges
  ! (pointing INTO the block), Z up.
  CONST num nBlockX := 500;         ! block length along wEPS X
  CONST num nBlockY := 500;         ! block length along wEPS Y
  CONST num nBlockZ := 200;         ! block height
  CONST bool bCornerOnTop := FALSE; ! TRUE if the wEPS origin is a TOP corner
  CONST num nMinFloor := 15;        ! minimum material left under the bowl
  CONST num nMinWall := 10;         ! minimum material left beside the bowl

  ! ---- Bowl geometry (mm) ------------------------------------------------
  CONST num nBowlR := 50;           ! radius at the rim (100 mm diameter)
  CONST num nBowlDepth := 20;       ! depth in the centre

  ! ---- Cutter and spindle ------------------------------------------------
  CONST num nToolR := 6;            ! flat end mill radius (12 mm cutter)
  CONST num nStickOut := 50;        ! cutter tip -> collet nose (mm)
  CONST num nSpindleR := 40;        ! spindle / collet envelope radius (mm)

  ! ---- Strategy ----------------------------------------------------------
  CONST num nRoughDown := 6;        ! roughing depth per level
  CONST num nRoughOver := 8;        ! roughing ring spacing (~65% of cutter)
  CONST num nAllow := 1.5;          ! stock left by roughing
  CONST num nClear := 3;            ! collet/spindle clearance when roughing
  CONST num nTiltMin := 10;         ! corner-contact lead angle (deg)
  CONST num nTiltMax := 25;         ! max lean from vertical (keeps clamp ~20 mm clear)
  CONST num nScallop := 0.15;       ! finish target ridge height (mm)
  CONST num nSemiStep := 3;         ! semi-finish spacing along the wall (mm)
  CONST num nArcsHalf := 12;        ! MoveC arcs per 180-deg half pass
  CONST num nSafeZ := 80;           ! clearance above stock top face
  PERS num nAirCut := 0;            ! > 0 lifts the whole job for dry runs
  ! Half-pass correction (mm) for a TCP that is slightly off the spindle axis.
  ! The two tilted halves are mirrored, so such an error makes one half
  ! bigger and the other smaller (a step where they meet). If the FIRST
  ! half is bigger, make this negative: nHalfCorr := -(step / 2).
  PERS num nHalfCorr := 0;

  ! ---- Feeds (mm/s) - EPS foam speeds ------------------------------------
  CONST speeddata vRough := [80,50,5000,1000];
  CONST speeddata vSemi := [100,50,5000,1000];
  CONST speeddata vFinish := [120,50,5000,1000];
  CONST speeddata vPlunge := [20,200,5000,1000];
  CONST speeddata vTravel := [100,100,5000,1000];

  ! ---- Tool and work object ----------------------------------------------

  ! tSpindle (calibrated tool) and wEPS (taught work object at the block
  ! corner) live in the module CalibData, so loading a new version of this
  ! module never overwrites your calibration.
  ! Bowl frame: centre of the block's top face, calculated in SetupBowl.
  PERS wobjdata wBowl := [FALSE,TRUE,"",[[0,0,0],[1,0,0,0]],[[0,0,0],[1,0,0,0]]];

  CONST jointtarget jHome := [[90,0,10,0,-45,0],[9E9,9E9,9E9,9E9,9E9,9E9]];
  ! Cutter vertical down, flange horizontal facing straight back toward the robot (-X)
  CONST robtarget pDown := [[0,0,0],[0,0,1,0],[0,0,0,0],[9E9,9E9,9E9,9E9,9E9,9E9]];
  ! Joint values at the hover point above the bowl, stored once in main.
  ! Going back there with MoveAbsJ keeps the wrist on the same side every time.
  VAR jointtarget jHover;

  PROC main()
    IF NOT SetupBowl() EXIT;
    ConfJ\Off;
    ConfL\Off;
    SingArea\Wrist;
    MoveAbsJ jHome, vTravel, fine, tool0;
    MoveJ PtV(0, 0, nSafeZ), vTravel, fine, tSpindle\WObj:=wBowl;
    jHover := CJointT();
    SpindleOn;
    Rough;
    SurfacePass nAllow / 2, nSemiStep, vSemi;
    SurfacePass 0, 0, vFinish;
    SpindleOff;
    MoveJ PtV(0, 0, nSafeZ), vTravel, fine, tSpindle\WObj:=wBowl;
    MoveAbsJ jHome, vTravel, fine, tool0;
  ENDPROC

  FUNC bool SetupBowl()
    VAR pose pWobj;
    VAR pos pUp;
    VAR pos pCenter;
    VAR num nTop;
    IF 2 * nBowlR + 2 * nMinWall > nBlockX OR 2 * nBowlR + 2 * nMinWall > nBlockY THEN
      TPWrite "Bowl does not fit the block (X/Y). Check nBlockX/Y, nBowlR.";
      RETURN FALSE;
    ENDIF
    IF nBowlDepth + nMinFloor > nBlockZ THEN
      TPWrite "Bowl is too deep for the block. Check nBlockZ, nBowlDepth.";
      RETURN FALSE;
    ENDIF
    ! wEPS only tells us WHERE the block is. The bowl frame is always built
    ! level (Z up) and facing away from the robot, so it does not matter
    ! whether wEPS was taught with Z up or Z down.
    pWobj := PoseMult(wEPS.uframe, wEPS.oframe);
    pUp := PoseVect([[0, 0, 0], pWobj.rot], [0, 0, 1]);
    nTop := nBlockZ;
    IF pUp.z < 0 nTop := -nBlockZ;   ! wEPS Z points down: "up" is -Z
    IF bCornerOnTop nTop := 0;
    pCenter := PoseVect(pWobj, [nBlockX / 2, nBlockY / 2, nTop]);
    wBowl := [FALSE, TRUE, "", [pCenter, OrientZYX(ATan2(pCenter.y, pCenter.x), 0, 0)], [[0, 0, 0], [1, 0, 0, 0]]];
    RETURN TRUE;
  ENDFUNC

  ! Cavity radius of the (offset) bowl at height z; 0 below the bottom.
  FUNC num CavityR(num z, num off)
    VAR num a;
    VAR num c;
    VAR num k;
    a := nBowlR - off;
    c := nBowlDepth - off;
    IF z >= 0 RETURN a;
    k := 1 - (z / c) * (z / c);
    IF k <= 0 RETURN 0;
    RETURN a * Sqrt(k);
  ENDFUNC

  !-----------------------------------------------------------------------
  ! Roughing, cutter vertical. Level by level: plunge in the centre, then
  ! rings outwards. Keeps cutter nAllow and spindle nClear from the wall.
  !-----------------------------------------------------------------------
  PROC Rough()
    VAR num nZ;
    VAR num nRMax;
    VAR num nRSpindle;
    VAR num nR;

    MoveL PtV(0, 0, 5), vTravel, fine, tSpindle\WObj:=wBowl;
    nZ := 0;
    WHILE nZ > -(nBowlDepth - nAllow) DO
      nZ := nZ - nRoughDown;
      IF nZ < -(nBowlDepth - nAllow) nZ := -(nBowlDepth - nAllow);
      nRMax := CavityR(nZ, nAllow) - nToolR;
      IF nZ + nStickOut < 0 THEN
        nRSpindle := CavityR(nZ + nStickOut, 0) - nSpindleR - nClear;
        IF nRSpindle < nRMax nRMax := nRSpindle;
      ENDIF

      MoveL PtV(0, 0, nZ), vPlunge, fine, tSpindle\WObj:=wBowl;
      nR := nRoughOver;
      WHILE nR < nRMax DO
        RingV nR, nZ, vRough;
        nR := nR + nRoughOver;
      ENDWHILE
      IF nRMax > 0.5 RingV nRMax, nZ, vRough;
      MoveL PtV(0, 0, nZ), vTravel, fine, tSpindle\WObj:=wBowl;
    ENDWHILE
    MoveL PtV(0, 0, nSafeZ), vTravel, fine, tSpindle\WObj:=wBowl;
  ENDPROC

  !-----------------------------------------------------------------------
  ! Two-half tilted surface pass (Y+ then Y-), rim -> bottom, at offset nOff.
  !-----------------------------------------------------------------------
  PROC SurfacePass(num nOff, num nStep, speeddata vCut)
    SurfaceHalf 1, nOff, nStep, vCut;
    SurfaceHalf -1, nOff, nStep, vCut;
  ENDPROC

  ! Mill one 180-deg half of the bowl with horizontal robot-side flange.
  !   nSide =  1 -> Y+ half (psi 180 <-> 0)
  !   nSide = -1 -> Y- half (psi 180 <-> 360)
  PROC SurfaceHalf(num nSide, num nOff, num nStep, speeddata vCut)
    VAR num t;
    VAR num nSr;
    VAR num nSz;
    VAR num nNr;
    VAR num nNz;
    VAR num nLen;
    VAR num nNormal;
    VAR num nPhi;
    VAR num nBeta;
    VAR num nOr;
    VAR num nOz;
    VAR num nDs;
    VAR num nSpace;
    VAR num nPsiStart;
    VAR num nPsiEnd;
    VAR bool bFirst := TRUE;
    VAR bool bFwd := TRUE;

    ! Back to the stored hover joints (not MoveJ: with ConfJ\Off the robot
    ! could pick another wrist setup and run axis 4 out of range).
    IF jHover.robax.rax_5 = 0 THEN
      ! Not stored yet (started without main): store it now.
      MoveJ PtV(0, 0, nSafeZ), vTravel, fine, tSpindle\WObj:=wBowl;
      jHover := CJointT();
    ENDIF
    MoveAbsJ jHover, vTravel, fine, tSpindle\WObj:=wBowl;

    t := 90;
    WHILE t > 0 DO
      ! Surface point and unit inward normal (into the bowl)
      nSr := nBowlR * Sin(t);
      nSz := -nBowlDepth * Cos(t);
      nNr := -nSr / (nBowlR * nBowlR);
      nNz := -nSz / (nBowlDepth * nBowlDepth);
      nLen := Sqrt(nNr * nNr + nNz * nNz);
      nNr := nNr / nLen;
      nNz := nNz / nLen;
      nSr := nSr + nOff * nNr;
      nSz := nSz + nOff * nNz;

      ! Wall slope angle -> cutter lean (clamped to keep clamp head clear)
      nNormal := ATan2(-nNr, nNz);
      nPhi := nNormal - nTiltMin;
      IF nPhi < 0 nPhi := 0;
      IF nPhi > nTiltMax nPhi := nTiltMax;
      nBeta := nNormal - nPhi;

      ! Cutter tip centre: outer corner of flat end on the surface
      nOr := nSr - nToolR * Cos(nPhi);
      nOz := nSz - nToolR * Sin(nPhi);

      IF nSide > 0 THEN
        IF bFwd THEN
          nPsiStart := 180;
          nPsiEnd := 0;
        ELSE
          nPsiStart := 0;
          nPsiEnd := 180;
        ENDIF
      ELSE
        IF bFwd THEN
          nPsiStart := 180;
          nPsiEnd := 360;
        ELSE
          nPsiStart := 360;
          nPsiEnd := 180;
        ENDIF
      ENDIF

      IF bFirst THEN
        MoveL PtH(nOr, nSafeZ, nPsiStart, nPhi, nSide), vTravel, fine, tSpindle\WObj:=wBowl;
        MoveL PtH(nOr, nOz + 5, nPsiStart, nPhi, nSide), vTravel, z5, tSpindle\WObj:=wBowl;
        MoveL PtH(nOr, nOz, nPsiStart, nPhi, nSide), vPlunge, z1, tSpindle\WObj:=wBowl;
        bFirst := FALSE;
      ENDIF

      IF Abs(nOr + nSide * nHalfCorr) > 1 THEN
        HalfArc nOr, nOz, nPsiStart, nPsiEnd, nPhi, nSide, vCut;
        bFwd := NOT bFwd;
      ELSE
        MoveL PtH(nOr, nOz, nPsiStart, nPhi, nSide), vCut, z1, tSpindle\WObj:=wBowl;
      ENDIF

      ! Next ring toward bottom
      nSpace := nStep;
      IF nSpace <= 0 THEN
        nSpace := 2 * nScallop / Sin(2 * nBeta);
        IF nSpace > 2.5 nSpace := 2.5;
        IF nSpace < 0.4 nSpace := 0.4;
      ENDIF
      nDs := Sqrt(Pow(nBowlR * Cos(t), 2) + Pow(nBowlDepth * Sin(t), 2)) * pi / 180;
      t := t - nSpace / nDs;
    ENDWHILE

    MoveL PtH(nOr, nSafeZ, nPsiEnd, nPhi, nSide), vTravel, fine, tSpindle\WObj:=wBowl;
  ENDPROC

  ! Full circle, cutter vertical, radius nR at height nZ (4 arcs, CCW).
  PROC RingV(num nR, num nZ, speeddata vCut)
    VAR num c;
    c := nR * 0.70711;
    MoveL PtV(nR, 0, nZ), vCut, z1, tSpindle\WObj:=wBowl;
    MoveC PtV(c, c, nZ), PtV(0, nR, nZ), vCut, z1, tSpindle\WObj:=wBowl;
    MoveC PtV(-c, c, nZ), PtV(-nR, 0, nZ), vCut, z1, tSpindle\WObj:=wBowl;
    MoveC PtV(-c, -c, nZ), PtV(0, -nR, nZ), vCut, z1, tSpindle\WObj:=wBowl;
    MoveC PtV(c, -c, nZ), PtV(nR, 0, nZ), vCut, z1, tSpindle\WObj:=wBowl;
  ENDPROC

  ! 180-deg tilted arc from nA0 to nA1 using nArcsHalf MoveC segments.
  PROC HalfArc(num nR, num nZ, num nA0, num nA1, num nPhi, num nSide, speeddata vCut)
    VAR num da;
    VAR num aMid;
    VAR num aEnd;
    da := (nA1 - nA0) / nArcsHalf;
    MoveL PtH(nR, nZ, nA0, nPhi, nSide), vCut, z1, tSpindle\WObj:=wBowl;
    FOR k FROM 1 TO nArcsHalf DO
      aMid := nA0 + (k - 0.5) * da;
      aEnd := nA0 + k * da;
      MoveC PtH(nR, nZ, aMid, nPhi, nSide), PtH(nR, nZ, aEnd, nPhi, nSide), vCut, z1, tSpindle\WObj:=wBowl;
    ENDFOR
  ENDPROC

  ! Cutter pointing straight down at (x, y, z) in wBowl.
  FUNC robtarget PtV(num x, num y, num z)
    VAR robtarget p;
    p := pDown;
    p.trans := [x, y, z + nAirCut];
    RETURN p;
  ENDFUNC

  ! 5-axis tilted target with robot flange ALWAYS horizontal and tangent
  ! on the robot side:
  !   nSide > 0 (Y+ half): OrientZYX(nPsi + 90, 0, 180 - nPhi)
  !   nSide < 0 (Y- half): OrientZYX(nPsi - 90, 0, 180 + nPhi)
  FUNC robtarget PtH(num nR, num nZ, num nPsi, num nPhi, num nSide)
    VAR robtarget p;
    VAR num nRc;
    p := pDown;
    nRc := nR + nSide * nHalfCorr;
    p.trans := [nRc * Cos(nPsi), nRc * Sin(nPsi), nZ + nAirCut];
    IF nSide > 0 THEN
      p.rot := OrientZYX(nPsi + 90, 0, 180 - nPhi);
    ELSE
      p.rot := OrientZYX(nPsi - 90, 0, 180 + nPhi);
    ENDIF
    RETURN p;
  ENDFUNC

  PROC SpindleOn()
    ! SetDO doSpindleOn, 1;      ! <- your spindle start signal
    TPWrite "Spindle ON";
    WaitTime 3;
  ENDPROC

  PROC SpindleOff()
    ! SetDO doSpindleOn, 0;
    TPWrite "Spindle OFF";
    WaitTime 1;
  ENDPROC
ENDMODULE
