MODULE CalibData
  ! Calibration data for MainModule. Load this ONCE on the robot and leave it
  ! there; replacing MainModule does not touch these values.
  ! After calibrating on the FlexPendant, the controller keeps the new values
  ! here. Only edit/re-send this file if you want to change them on purpose.

  ! Spindle tool. tframe.trans = your 4-point TCP result.
  ! Keep tframe.rot = [0.707107,0,0.707107,0] (cutter along tool Z) -
  ! MainModule's tilted passes depend on it.
  PERS tooldata tSpindle := [TRUE,[[158,0,122],[0.707107,0,0.707107,0]],[8,[60,0,115],[1,0,0,0],0,0,0]];

  ! Work object at a corner of the EPS block, X and Y along the block edges.
  TASK PERS wobjdata wEPS := [FALSE,TRUE,"",[[400,900,725],[0,0,1,0]],[[0,0,0],[1,0,0,0]]];
ENDMODULE
