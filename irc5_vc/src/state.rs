//! Central IRC5 Virtual Controller state, 40 Hz real-time tick, Event Log, and I/O.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::path::Path;
use std::sync::Arc;

use crate::json_util::{fmt_f64, json_arr, json_escape, json_obj};
use crate::kinematics::{RobotModel, find_model, fk, tool0_to_tcp};
use crate::motion::{ActiveMotion, MotionStep, apply_jog, step_motion};
use crate::rapid_builtins::BuiltinEnv;
use crate::rapid_parser::{ModuleAst, parse_module};
use crate::rapid_val::{ToolData, WobjData};
use crate::runtime::{ExecSideEffect, StepResult, TaskRuntime};
use crate::subs::{SubEvent, SubscriptionHub};

#[derive(Clone, Debug)]
pub struct IoSignal {
    pub name: String,
    pub sig_type: String,
    pub value: f64,
    pub simulated: bool,
    pub category: String,
    pub device: String,
    pub pulse_rem: f64,
}

#[derive(Clone, Debug)]
pub struct ElogEntry {
    pub seqnum: u64,
    pub domain: u8,
    pub msgtype: u8,
    pub code: i32,
    pub title: String,
    pub desc: String,
    pub tstamp: String,
}

pub struct TaskState {
    pub name: String,
    pub task_type: String,
    pub modules: Vec<(String, String, Option<ModuleAst>)>,
    pub runtime: TaskRuntime,
}

pub struct ControllerState {
    pub model: &'static RobotModel,
    pub system_name: String,
    pub opmode: String,
    pub ctrlstate: String,
    pub execstate: String,
    pub cycle: String,
    pub speedratio: u8,
    pub mastership: bool,
    pub rmmp_granted: bool,
    pub joints: [f64; 6],
    pub active_tool: ToolData,
    pub active_wobj: WobjData,
    pub active_motion: Option<ActiveMotion>,
    pub files: BTreeMap<String, Vec<u8>>,
    pub tasks: Vec<TaskState>,
    pub io: BTreeMap<String, IoSignal>,
    pub clocks: HashMap<String, (f64, bool)>,
    pub elog: VecDeque<ElogEntry>,
    pub next_elog_seq: u64,
    pub tp_log: VecDeque<String>,
    pub subs: Arc<SubscriptionHub>,
    pub sim_time: f64,
    pub time_scale: f64,
}

impl ControllerState {
    pub fn new(model_id: &str, programs_dir: Option<&Path>) -> Self {
        let model = find_model(model_id);
        let mut st = Self {
            model,
            system_name: format!("VC_{}", model.id),
            opmode: "AUTO".into(),
            ctrlstate: "motoron".into(),
            execstate: "stopped".into(),
            cycle: "once".into(),
            speedratio: 100,
            mastership: false,
            rmmp_granted: true,
            joints: [0.0, 0.0, 0.0, 0.0, 30.0, 0.0],
            active_tool: ToolData::tool0(),
            active_wobj: WobjData::wobj0(),
            active_motion: None,
            files: BTreeMap::new(),
            tasks: Vec::new(),
            io: BTreeMap::new(),
            clocks: HashMap::new(),
            elog: VecDeque::new(),
            next_elog_seq: 1,
            tp_log: VecDeque::new(),
            subs: Arc::new(SubscriptionHub::new()),
            sim_time: 0.0,
            time_scale: 1.0,
        };
        st.seed_defaults(programs_dir);
        st.log_event(1, 1, 10010, "Virtual Controller Ready", &format!("Native Rust IRC5 VC booted ({})", st.model.name));
        st
    }

    fn seed_defaults(&mut self, programs_dir: Option<&Path>) {
        for (name, ty, val, cat, dev) in [
            ("doSpindleOn", "DO", 0.0, "Spindle", "d652"),
            ("doAirBlast", "DO", 0.0, "Spindle", "d652"),
            ("doVacuum", "DO", 0.0, "Fixture", "d652"),
            ("diDoorClosed", "DI", 1.0, "Safety", "d652"),
            ("diPartPresent", "DI", 1.0, "Fixture", "d652"),
            ("aoSpindleRpm", "AO", 12000.0, "Spindle", "d652"),
            ("aiSpindleLoad", "AI", 0.0, "Spindle", "d652"),
            ("goProgramId", "GO", 1.0, "Cell", "d652"),
        ] {
            self.io.insert(name.to_ascii_lowercase(), IoSignal {
                name: name.into(), sig_type: ty.into(), value: val,
                simulated: false, category: cat.into(), device: dev.into(), pulse_rem: 0.0,
            });
        }
        let mut calib_src = String::from(
            "MODULE CalibData\n  PERS tooldata tSpindle := [TRUE,[[158,0,122],[0.707107,0,0.707107,0]],[8,[60,0,115],[1,0,0,0],0,0,0]];\n  TASK PERS wobjdata wEPS := [FALSE,TRUE,\"\",[[400,900,725],[0,0,1,0]],[[0,0,0],[1,0,0,0]]];\nENDMODULE\n"
        );
        let mut main_src = String::from(
            "MODULE MainModule\n  CONST jointtarget jHome := [[0,0,0,0,30,0],[9E9,9E9,9E9,9E9,9E9,9E9]];\n  CONST robtarget pStart := [[250,250,260],[0,0,1,0],[0,0,0,0],[9E9,9E9,9E9,9E9,9E9,9E9]];\n  PROC main()\n    TPWrite \"Virtual IRC5 ready\";\n    MoveAbsJ jHome, v500, fine, tool0;\n    MoveJ pStart, v300, z10, tSpindle\\WObj:=wEPS;\n    MoveL Offs(pStart,0,0,-40), v100, fine, tSpindle\\WObj:=wEPS;\n    WaitTime 0.5;\n    MoveL pStart, v200, fine, tSpindle\\WObj:=wEPS;\n    MoveAbsJ jHome, v500, fine, tool0;\n  ENDPROC\nENDMODULE\n"
        );
        if let Some(dir) = programs_dir {
            if let Ok(s) = std::fs::read_to_string(dir.join("CalibData.mod")) { calib_src = s; }
            if let Ok(s) = std::fs::read_to_string(dir.join("BowlMill6Axis.mod")) {
                main_src = s.replacen("MODULE BowlMill6Axis", "MODULE MainModule", 1);
            }
        }
        self.files.insert("$HOME/CalibData.mod".into(), calib_src.as_bytes().to_vec());
        self.files.insert("$HOME/MainModule.mod".into(), main_src.as_bytes().to_vec());

        let mut t1 = TaskState {
            name: "T_ROB1".into(), task_type: "normal".into(),
            modules: vec![("BASE".into(), "SysMod".into(), None), ("USER".into(), "SysMod".into(), None)],
            runtime: TaskRuntime::new("T_ROB1"),
        };
        if let (Some(ast), _) = parse_module(&calib_src) { t1.modules.push(("CalibData".into(), "ProgMod".into(), Some(ast))); }
        if let (Some(ast), _) = parse_module(&main_src) { t1.modules.push(("MainModule".into(), "ProgMod".into(), Some(ast))); }
        let asts: Vec<ModuleAst> = t1.modules.iter().filter_map(|(_, _, a)| a.clone()).collect();
        t1.runtime.load_modules(&asts, false);
        let _ = t1.runtime.reset_pp_to_main();

        let t2 = TaskState {
            name: "T_FTSensor".into(), task_type: "semistatic".into(),
            modules: vec![("FTSensor".into(), "ProgMod".into(), None), ("BASE".into(), "SysMod".into(), None)],
            runtime: TaskRuntime::new("T_FTSensor"),
        };
        self.tasks = vec![t1, t2];
    }

    pub fn log_event(&mut self, domain: u8, msgtype: u8, code: i32, title: &str, desc: &str) {
        let seq = self.next_elog_seq;
        self.next_elog_seq += 1;
        let entry = ElogEntry { seqnum: seq, domain, msgtype, code, title: title.into(), desc: desc.into(), tstamp: format!("T+{:.1}s", self.sim_time) };
        let j = elog_json(&entry);
        self.elog.push_front(entry);
        while self.elog.len() > 200 { self.elog.pop_back(); }
        self.subs.publish("/rw/elog/0", "elog-message", j);
    }

    pub fn publish_panel(&self) {
        self.subs.publish("/rw/panel/opmode", "opmode", json_obj(&[("opmode", json_escape(&self.opmode))]));
        self.subs.publish("/rw/panel/ctrlstate", "ctrlstate", json_obj(&[("ctrlstate", json_escape(&self.ctrlstate))]));
        self.subs.publish("/rw/panel/speedratio", "speedratio", json_obj(&[("speedratio", self.speedratio.to_string())]));
    }

    pub fn publish_exec_and_pp(&self) {
        self.subs.publish("/rw/rapid/execution", "rap-execution", json_obj(&[
            ("ctrlexecstate", json_escape(&self.execstate)), ("cycle", json_escape(&self.cycle)),
        ]));
        if let Some(t1) = self.tasks.first() {
            if let Some(pp) = t1.runtime.current_pp() {
                self.subs.publish(&format!("/rw/rapid/tasks/{}/pcp", t1.name), "rap-pcp", json_obj(&[
                    ("module", json_escape(&pp.module)), ("routine", json_escape(&pp.routine)), ("line", pp.line.to_string()),
                ]));
            }
        }
    }

    pub fn publish_motion(&self) {
        let kind = self.active_motion.as_ref().map(|m| m.kind_name).unwrap_or("Idle");
        self.publish_motion_kind(kind);
    }

    pub fn publish_motion_kind(&self, kind: &str) {
        let tcp = tool0_to_tcp(fk(self.model, self.joints), self.active_tool.tframe, self.active_wobj.frame());
        let wobj_f = self.active_wobj.frame();
        self.subs.publish("/rw/motionsystem/mechunits/ROB_1/jointtarget", "jointtarget", json_obj(&[
            ("joints", json_arr(&self.joints.iter().map(|v| fmt_f64(*v)).collect::<Vec<_>>())),
            ("tcp", json_arr(&tcp.p.iter().map(|v| fmt_f64(*v)).collect::<Vec<_>>())),
            ("orient", json_arr(&tcp.q.iter().map(|v| fmt_f64(*v)).collect::<Vec<_>>())),
            ("tool", json_escape(&self.active_tool.name)),
            ("tool_p", json_arr(&self.active_tool.tframe.p.iter().map(|v| fmt_f64(*v)).collect::<Vec<_>>())),
            ("tool_q", json_arr(&self.active_tool.tframe.q.iter().map(|v| fmt_f64(*v)).collect::<Vec<_>>())),
            ("wobj", json_escape(&self.active_wobj.name)),
            ("wobj_p", json_arr(&wobj_f.p.iter().map(|v| fmt_f64(*v)).collect::<Vec<_>>())),
            ("wobj_q", json_arr(&wobj_f.q.iter().map(|v| fmt_f64(*v)).collect::<Vec<_>>())),
            ("kind", json_escape(kind)),
        ]));
    }

    pub fn initial_sub_events(&self) -> Vec<SubEvent> {
        let mut evs = vec![
            SubEvent { uri: "/rw/panel/opmode".into(), title: "opmode".into(), data_json: json_obj(&[("opmode", json_escape(&self.opmode))]) },
            SubEvent { uri: "/rw/panel/ctrlstate".into(), title: "ctrlstate".into(), data_json: json_obj(&[("ctrlstate", json_escape(&self.ctrlstate))]) },
            SubEvent { uri: "/rw/panel/speedratio".into(), title: "speedratio".into(), data_json: json_obj(&[("speedratio", self.speedratio.to_string())]) },
            SubEvent { uri: "/rw/rapid/execution".into(), title: "rap-execution".into(), data_json: json_obj(&[("ctrlexecstate", json_escape(&self.execstate)), ("cycle", json_escape(&self.cycle))]) },
        ];
        if let Some(t1) = self.tasks.first() {
            if let Some(pp) = t1.runtime.current_pp() {
                evs.push(SubEvent {
                    uri: format!("/rw/rapid/tasks/{}/pcp", t1.name), title: "rap-pcp".into(),
                    data_json: json_obj(&[("module", json_escape(&pp.module)), ("routine", json_escape(&pp.routine)), ("line", pp.line.to_string())]),
                });
            }
        }
        let tcp = tool0_to_tcp(fk(self.model, self.joints), self.active_tool.tframe, self.active_wobj.frame());
        evs.push(SubEvent {
            uri: "/rw/motionsystem/mechunits/ROB_1/jointtarget".into(), title: "jointtarget".into(),
            data_json: json_obj(&[
                ("joints", json_arr(&self.joints.iter().map(|v| fmt_f64(*v)).collect::<Vec<_>>())),
                ("tcp", json_arr(&tcp.p.iter().map(|v| fmt_f64(*v)).collect::<Vec<_>>())),
                ("tool", json_escape(&self.active_tool.name)), ("wobj", json_escape(&self.active_wobj.name)), ("kind", json_escape("Idle")),
            ]),
        });
        evs
    }

    pub fn load_module_from_file(&mut self, task_name: &str, mod_path: &str) -> Result<String, (i32, String)> {
        let key = normalize_fs_path(mod_path);
        let bytes = self.files.get(&key).cloned().ok_or_else(|| (40201, format!("File not found: {mod_path}")))?;
        let text = String::from_utf8_lossy(&bytes).into_owned();
        let (ast_opt, errs) = parse_module(&text);
        if !errs.is_empty() {
            let (ln, msg) = &errs[0];
            self.log_event(5, 3, 40223, "RAPID Syntax Error", &format!("{mod_path}:{ln}: {msg}"));
            return Err((40223, format!("Syntax error on line {ln}: {msg}")));
        }
        let ast = ast_opt.ok_or_else(|| (40223, format!("No MODULE declaration found in {mod_path}")))?;
        let (mod_name, mod_type) = (ast.name.clone(), if ast.is_sys { "SysMod" } else { "ProgMod" }.to_string());
        let Some(task) = self.tasks.iter_mut().find(|t| t.name.eq_ignore_ascii_case(task_name)) else {
            return Err((40202, format!("Task '{task_name}' not found")));
        };
        if let Some(slot) = task.modules.iter_mut().find(|(n, _, _)| n.eq_ignore_ascii_case(&mod_name)) {
            *slot = (mod_name.clone(), mod_type, Some(ast));
        } else {
            task.modules.push((mod_name.clone(), mod_type, Some(ast)));
        }
        let asts: Vec<ModuleAst> = task.modules.iter().filter_map(|(_, _, a)| a.clone()).collect();
        task.runtime.load_modules(&asts, false);
        self.log_event(5, 1, 40105, "Module Loaded", &format!("Loaded {mod_name} into {task_name}"));
        Ok(mod_name)
    }

    pub fn jog(&mut self, mode: &str, deltas: [f64; 6]) -> Result<[f64; 6], String> {
        if self.execstate == "running" { return Err("Stop program before jogging".into()); }
        if self.ctrlstate != "motoron" { return Err("Turn Motors ON before jogging".into()); }
        let next = apply_jog(self.model, self.joints, &self.active_tool, mode, deltas)?;
        self.joints = next;
        self.publish_motion();
        Ok(next)
    }

    pub fn set_io_value(&mut self, name: &str, value: f64, allow_input: bool) -> Result<(), String> {
        let key = name.to_ascii_lowercase();
        let Some(sig) = self.io.get_mut(&key) else { return Err(format!("Signal '{name}' not found")); };
        if !allow_input && matches!(sig.sig_type.as_str(), "DI" | "AI" | "GI") {
            return Err(format!("Input signal '{}' is read-only via RWS", sig.name));
        }
        sig.value = value;
        if allow_input { sig.simulated = true; }
        let (sn, st) = (sig.name.clone(), sig.sig_type.clone());
        self.subs.publish(&format!("/rw/iosystem/signals/{sn}"), "ios-signal", json_obj(&[
            ("name", json_escape(&sn)), ("type", json_escape(&st)), ("lvalue", json_escape(&fmt_f64(value))),
        ]));
        Ok(())
    }

    pub fn tick(&mut self, dt_wall: f64) {
        let dt = dt_wall * self.time_scale.clamp(0.1, 100.0);
        self.sim_time += dt;
        let mut pulse_done = Vec::new();
        for sig in self.io.values_mut() {
            if sig.pulse_rem > 0.0 {
                sig.pulse_rem -= dt;
                if sig.pulse_rem <= 0.0 { sig.pulse_rem = 0.0; sig.value = 0.0; pulse_done.push((sig.name.clone(), sig.sig_type.clone())); }
            }
        }
        for (name, ty) in pulse_done {
            self.subs.publish(&format!("/rw/iosystem/signals/{name}"), "ios-signal", json_obj(&[
                ("name", json_escape(&name)), ("type", json_escape(&ty)), ("lvalue", json_escape("0")),
            ]));
        }
        for (elapsed, running) in self.clocks.values_mut() { if *running { *elapsed += dt; } }
        if self.execstate != "running" { return; }
        if self.ctrlstate != "motoron" { self.execstate = "stopped".into(); self.active_motion = None; self.publish_exec_and_pp(); return; }

        if let Some(mut m) = self.active_motion.take() {
            let kname = m.kind_name;
            match step_motion(&mut m, self.model, self.joints, dt, self.speedratio) {
                MotionStep::Moving(j) => { self.joints = j; self.active_tool = m.tool.clone(); self.active_wobj = m.wobj.clone(); self.active_motion = Some(m); self.publish_motion_kind(kname); return; }
                MotionStep::Done(j) => { self.joints = j; self.active_tool = m.tool.clone(); self.active_wobj = m.wobj.clone(); self.publish_motion_kind(kname); }
                MotionStep::Fault(code, msg) => { self.execstate = "stopped".into(); self.log_event(6, 3, code, "Motion Supervision Error", &msg); self.publish_exec_and_pp(); return; }
            }
        }

        let io_map: HashMap<String, f64> = self.io.iter().map(|(k, s)| (k.clone(), s.value)).collect();
        let clk_map: HashMap<String, f64> = self.clocks.iter().map(|(k, (v, _))| (k.clone(), *v)).collect();
        let mut effects = Vec::new();
        let prev_pp = self.tasks.first().and_then(|t| t.runtime.current_pp()).map(|p| (p.module, p.line));
        let mut outcome = StepResult::Continue;
        for _ in 0..40 {
            let env = BuiltinEnv {
                model: self.model, joints: self.joints, active_tool: &self.active_tool,
                active_wobj: &self.active_wobj, opmode: &self.opmode, io_values: &io_map, clocks: &clk_map,
            };
            let Some(t1) = self.tasks.first_mut() else { outcome = StepResult::Done; break; };
            outcome = t1.runtime.step_one(&env, &mut effects);
            if !matches!(outcome, StepResult::Continue) || !effects.is_empty() { break; }
        }
        for eff in effects { self.apply_side_effect(eff); }

        match outcome {
            StepResult::Continue | StepResult::WaitCond => {}
            StepResult::Motion(m) => { self.active_tool = m.tool.clone(); self.active_wobj = m.wobj.clone(); self.active_motion = Some(m); }
            StepResult::Paused(msg) => { self.execstate = "stopped".into(); self.log_event(5, 1, 40102, "Program Stopped", &msg); self.publish_exec_and_pp(); return; }
            StepResult::Done => {
                if self.cycle == "forever" { if let Some(t1) = self.tasks.first_mut() { let _ = t1.runtime.reset_pp_to_main(); } }
                else { self.execstate = "stopped".into(); self.log_event(5, 1, 40103, "Program Execution Completed", "Task T_ROB1 reached end of main()"); self.publish_exec_and_pp(); return; }
            }
            StepResult::Fault(code, msg) => { self.execstate = "stopped".into(); self.log_event(5, 3, code, "RAPID Execution Error", &msg); self.publish_exec_and_pp(); return; }
        }
        let next_pp = self.tasks.first().and_then(|t| t.runtime.current_pp()).map(|p| (p.module, p.line));
        if next_pp != prev_pp { self.publish_exec_and_pp(); }
    }

    fn apply_side_effect(&mut self, eff: ExecSideEffect) {
        match eff {
            ExecSideEffect::SetIo { name, value } => { let _ = self.set_io_value(&name, value, false); }
            ExecSideEffect::PulseIo { name, duration } => {
                if let Some(sig) = self.io.get_mut(&name.to_ascii_lowercase()) {
                    sig.value = 1.0; sig.pulse_rem = duration.max(0.05);
                    let (sn, st) = (sig.name.clone(), sig.sig_type.clone());
                    self.subs.publish(&format!("/rw/iosystem/signals/{sn}"), "ios-signal", json_obj(&[("name", json_escape(&sn)), ("type", json_escape(&st)), ("lvalue", json_escape("1"))]));
                }
            }
            ExecSideEffect::TpWrite(msg) => {
                self.tp_log.push_back(msg.clone());
                while self.tp_log.len() > 100 { self.tp_log.pop_front(); }
                self.subs.publish("/rw/tpwrite", "tpwrite", json_obj(&[("text", json_escape(&msg))]));
                self.log_event(5, 1, 40101, "TPWrite", &msg);
            }
            ExecSideEffect::TpErase => { self.tp_log.clear(); }
            ExecSideEffect::ErrWrite { title, msg } => { self.log_event(5, 3, 40250, &title, &msg); }
            ExecSideEffect::ClockOp { name, op } => {
                let e = self.clocks.entry(name.to_ascii_lowercase()).or_insert((0.0, false));
                match op { "reset" => e.0 = 0.0, "start" => e.1 = true, _ => e.1 = false }
            }
        }
    }
}

pub fn normalize_fs_path(raw: &str) -> String {
    let s = raw.trim().trim_start_matches("/fileservice/");
    if let Some(rest) = s.strip_prefix("HOME:/").or_else(|| s.strip_prefix("HOME:")) {
        format!("$HOME/{}", rest.trim_start_matches('/'))
    } else if s.starts_with("$HOME") {
        s.to_string()
    } else {
        format!("$HOME/{}", s.trim_start_matches('/'))
    }
}

pub fn elog_json(e: &ElogEntry) -> String {
    json_obj(&[
        ("_type", json_escape("elog-message")), ("seqnum", json_escape(&e.seqnum.to_string())),
        ("domain", json_escape(&e.domain.to_string())), ("msgtype", json_escape(&e.msgtype.to_string())),
        ("code", json_escape(&e.code.to_string())), ("title", json_escape(&e.title)),
        ("desc", json_escape(&e.desc)), ("tstamp", json_escape(&e.tstamp)),
    ])
}
