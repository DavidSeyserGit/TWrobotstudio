//! Compressed `.irc5vc` DEFLATE snapshot export/import and fast live telemetry JSON.

use std::io::{Read, Write};

use flate2::Compression;
use flate2::read::DeflateDecoder;
use flate2::write::DeflateEncoder;

use crate::json_util::{JVal, fmt_f64, json_arr, json_escape, json_obj, parse_json};
use crate::kinematics::{conf_of, find_model, fk, tool0_to_tcp};
use crate::rapid_val::{format_rapid_val, parse_rapid_literal};
use crate::state::ControllerState;

pub fn export_compressed(st: &ControllerState) -> Result<Vec<u8>, String> {
    let files_j: Vec<String> = st.files.iter().map(|(k, v)| {
        json_obj(&[("path", json_escape(k)), ("text", json_escape(&String::from_utf8_lossy(v)))])
    }).collect();
    let pers_j: Vec<String> = st.tasks.first().map(|t| {
        t.runtime.globals.values().filter(|s| s.storage == "PERS").map(|s| {
            json_obj(&[("name", json_escape(&s.name)), ("val", json_escape(&format_rapid_val(&s.val)))])
        }).collect()
    }).unwrap_or_default();
    let io_j: Vec<String> = st.io.values().map(|s| {
        json_obj(&[("name", json_escape(&s.name)), ("val", fmt_f64(s.value))])
    }).collect();
    let raw = json_obj(&[
        ("format", json_escape("irc5vc-1")),
        ("model", json_escape(st.model.id)),
        ("opmode", json_escape(&st.opmode)),
        ("ctrlstate", json_escape(&st.ctrlstate)),
        ("speedratio", st.speedratio.to_string()),
        ("joints", json_arr(&st.joints.iter().map(|v| fmt_f64(*v)).collect::<Vec<_>>())),
        ("files", json_arr(&files_j)),
        ("pers", json_arr(&pers_j)),
        ("io", json_arr(&io_j)),
    ]);
    let mut enc = DeflateEncoder::new(Vec::new(), Compression::best());
    enc.write_all(raw.as_bytes()).map_err(|e| e.to_string())?;
    enc.finish().map_err(|e| e.to_string())
}

pub fn import_compressed(st: &mut ControllerState, data: &[u8]) -> Result<(), String> {
    let mut dec = DeflateDecoder::new(data);
    let mut s = String::new();
    dec.read_to_string(&mut s).map_err(|e| format!("Invalid .irc5vc archive: {e}"))?;
    let jv = parse_json(&s)?;
    let obj = jv.as_obj().ok_or("Snapshot root must be object")?;
    if let Some(m) = obj.get("model").and_then(JVal::as_str) {
        st.model = find_model(m);
        st.system_name = format!("VC_{}", st.model.id);
    }
    if let Some(o) = obj.get("opmode").and_then(JVal::as_str) { st.opmode = o.into(); }
    if let Some(c) = obj.get("ctrlstate").and_then(JVal::as_str) { st.ctrlstate = c.into(); }
    if let Some(sr) = obj.get("speedratio").and_then(JVal::as_f64) { st.speedratio = sr.clamp(0.0, 100.0) as u8; }
    if let Some(ja) = obj.get("joints").and_then(JVal::as_arr) {
        if ja.len() == 6 { for i in 0..6 { st.joints[i] = ja[i].as_f64().unwrap_or(0.0); } }
    }
    st.execstate = "stopped".into();
    st.active_motion = None;
    if let Some(files) = obj.get("files").and_then(JVal::as_arr) {
        st.files.clear();
        for item in files {
            if let Some(fo) = item.as_obj() {
                if let (Some(p), Some(t)) = (fo.get("path").and_then(JVal::as_str), fo.get("text").and_then(JVal::as_str)) {
                    st.files.insert(p.into(), t.as_bytes().to_vec());
                    if p.ends_with(".mod") { let _ = st.load_module_from_file("T_ROB1", p); }
                }
            }
        }
    }
    if let Some(pers) = obj.get("pers").and_then(JVal::as_arr) {
        if let Some(t1) = st.tasks.first_mut() {
            for item in pers {
                if let Some(po) = item.as_obj() {
                    if let (Some(n), Some(v)) = (po.get("name").and_then(JVal::as_str), po.get("val").and_then(JVal::as_str)) {
                        if let (Ok(parsed), Some(slot)) = (parse_rapid_literal(v), t1.runtime.globals.get_mut(&n.to_ascii_lowercase())) {
                            slot.val = parsed;
                        }
                    }
                }
            }
        }
    }
    if let Some(ios) = obj.get("io").and_then(JVal::as_arr) {
        for item in ios {
            if let Some(ioo) = item.as_obj() {
                if let (Some(n), Some(v)) = (ioo.get("name").and_then(JVal::as_str), ioo.get("val").and_then(JVal::as_f64)) {
                    let _ = st.set_io_value(n, v, true);
                }
            }
        }
    }
    if let Some(t1) = st.tasks.first_mut() { let _ = t1.runtime.reset_pp_to_main(); }
    st.publish_panel();
    st.publish_exec_and_pp();
    st.publish_motion();
    st.log_event(3, 1, 10030, "Snapshot Restored", &format!("Restored compressed .irc5vc ({} bytes)", data.len()));
    Ok(())
}

pub fn telemetry_json(st: &ControllerState) -> String {
    let tcp = tool0_to_tcp(fk(st.model, st.joints), st.active_tool.tframe, st.active_wobj.frame());
    let conf = conf_of(st.model, st.joints);
    let pp_json = st.tasks.first().and_then(|t| t.runtime.current_pp()).map(|p| {
        json_obj(&[("module", json_escape(&p.module)), ("routine", json_escape(&p.routine)), ("line", p.line.to_string())])
    }).unwrap_or_else(|| "null".into());
    let tp_arr: Vec<String> = st.tp_log.iter().rev().take(12).rev().map(|s| json_escape(s)).collect();
    let wobj_f = st.active_wobj.frame();
    json_obj(&[
        ("model", json_escape(st.model.id)),
        ("modelName", json_escape(st.model.name)),
        ("opmode", json_escape(&st.opmode)),
        ("ctrlstate", json_escape(&st.ctrlstate)),
        ("execution", json_escape(&st.execstate)),
        ("speedratio", st.speedratio.to_string()),
        ("timeScale", fmt_f64(st.time_scale)),
        ("joints", json_arr(&st.joints.iter().map(|v| fmt_f64(*v)).collect::<Vec<_>>())),
        ("tcp", json_arr(&tcp.p.iter().map(|v| fmt_f64(*v)).collect::<Vec<_>>())),
        ("orient", json_arr(&tcp.q.iter().map(|v| fmt_f64(*v)).collect::<Vec<_>>())),
        ("conf", json_arr(&conf.iter().map(|v| v.to_string()).collect::<Vec<_>>())),
        ("tool", json_escape(&st.active_tool.name)),
        ("tool_p", json_arr(&st.active_tool.tframe.p.iter().map(|v| fmt_f64(*v)).collect::<Vec<_>>())),
        ("tool_q", json_arr(&st.active_tool.tframe.q.iter().map(|v| fmt_f64(*v)).collect::<Vec<_>>())),
        ("wobj", json_escape(&st.active_wobj.name)),
        ("wobj_p", json_arr(&wobj_f.p.iter().map(|v| fmt_f64(*v)).collect::<Vec<_>>())),
        ("wobj_q", json_arr(&wobj_f.q.iter().map(|v| fmt_f64(*v)).collect::<Vec<_>>())),
        ("pp", pp_json),
        ("tp", json_arr(&tp_arr)),
    ])
}
