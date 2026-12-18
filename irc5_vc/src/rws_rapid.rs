//! RWS sub-handlers for tasks, modules, symbols, motionsystem, and fileservice.

use std::collections::HashMap;

use crate::json_util::{fmt_f64, json_escape, json_obj, pct_decode, rws_hal};
use crate::kinematics::{conf_of, fk, tool0_to_tcp};
use crate::rapid_val::{ToolData, WobjData, format_rapid_val, parse_rapid_literal, val_to_tool, val_to_wobj};
use crate::rws::{RwsResp, err_resp, json_resp, ok_empty};
use crate::state::{ControllerState, normalize_fs_path};

pub fn handle_task_path(st: &mut ControllerState, m: &str, rest: &str, action: &str, form: &HashMap<String, String>) -> RwsResp {
    let parts: Vec<&str> = rest.split('/').collect();
    let task_name = pct_decode(parts[0]);
    if parts.len() == 1 {
        if m == "GET" {
            let enc = parts[0];
            return json_resp(200, json_obj(&[
                ("_title", json_escape("rap-task")),
                ("_links", json_obj(&[("modules", json_obj(&[("href", json_escape(&format!("/rw/rapid/tasks/{enc}/modules?json=1")))]))])),
            ]));
        }
        if m == "POST" && action == "loadmod" {
            let mp = form.get("modulepath").map(String::as_str).unwrap_or("");
            return match st.load_module_from_file(&task_name, mp) {
                Ok(_) => ok_empty(),
                Err((code, msg)) => err_resp(400, code, &msg),
            };
        }
    }
    if parts.len() == 2 && parts[1] == "modules" && m == "GET" {
        let Some(t) = st.tasks.iter().find(|t| t.name.eq_ignore_ascii_case(&task_name)) else {
            return err_resp(404, 404, "Task not found");
        };
        let items: Vec<String> = t.modules.iter().map(|(n, ty, _)| json_obj(&[("name", json_escape(n)), ("type", json_escape(ty))])).collect();
        return json_resp(200, rws_hal("rap-modules", &items));
    }
    if parts.len() == 2 && parts[1] == "pcp" && m == "GET" {
        let Some(t) = st.tasks.iter().find(|t| t.name.eq_ignore_ascii_case(&task_name)) else {
            return err_resp(404, 404, "Task not found");
        };
        if let Some(pp) = t.runtime.current_pp() {
            return json_resp(200, rws_hal("rap-pcp", &[json_obj(&[
                ("_title", json_escape("progpointer")),
                ("modulem", json_escape(&pp.module)),
                ("routinem", json_escape(&pp.routine)),
                ("begposition", json_escape(&format!("{},1", pp.line))),
            ])]));
        }
        return json_resp(200, rws_hal("rap-pcp", &[]));
    }
    err_resp(404, 404, "Task resource not found")
}

pub fn handle_symbol_search(st: &ControllerState, form: &HashMap<String, String>) -> RwsResp {
    let blockurl = form.get("blockurl").map(String::as_str).unwrap_or("RAPID/T_ROB1");
    let symtyp = form.get("symtyp").map(String::as_str).unwrap_or("per|var").to_ascii_lowercase();
    let segs: Vec<&str> = blockurl.split('/').filter(|s| !s.is_empty()).collect();
    let task_name = segs.get(1).copied().unwrap_or("T_ROB1");
    let mod_filter = segs.get(2).copied();
    let Some(t) = st.tasks.iter().find(|t| t.name.eq_ignore_ascii_case(task_name)) else {
        return json_resp(200, rws_hal("rap-symbols", &[]));
    };
    let (want_per, want_var, want_con) = (symtyp.contains("per"), symtyp.contains("var"), symtyp.contains("con"));
    let mut items = Vec::new();
    for slot in t.runtime.globals.values() {
        if let Some(mf) = mod_filter { if !slot.module.eq_ignore_ascii_case(mf) { continue; } }
        let code = match slot.storage.as_str() { "PERS" => "per", "CONST" => "con", _ => "var" };
        if (code == "per" && !want_per) || (code == "var" && !want_var) || (code == "con" && !want_con) { continue; }
        items.push(json_obj(&[
            ("name", json_escape(&slot.name)),
            ("symtyp", json_escape(code)),
            ("dattyp", json_escape(&slot.ty)),
            ("symburl", json_escape(&format!("RAPID/{}/{}/{}", t.name, slot.module, slot.name))),
        ]));
    }
    json_resp(200, rws_hal("rap-symbols", &items))
}

pub fn handle_symbol_data(st: &mut ControllerState, m: &str, rest: &str, action: &str, form: &HashMap<String, String>) -> RwsResp {
    let parts: Vec<String> = rest.split('/').filter(|s| !s.is_empty()).map(pct_decode).collect();
    let (task_name, mod_opt, sym_name) = match parts.len() {
        2 => (parts[0].as_str(), None, parts[1].as_str()),
        3 => (parts[0].as_str(), Some(parts[1].as_str()), parts[2].as_str()),
        _ => return err_resp(400, 400, "Invalid symbol path"),
    };
    let Some(t) = st.tasks.iter_mut().find(|t| t.name.eq_ignore_ascii_case(task_name)) else {
        return err_resp(404, 404, "Task not found");
    };
    let key = sym_name.to_ascii_lowercase();
    if m == "GET" {
        let Some(slot) = t.runtime.globals.get(&key) else { return err_resp(404, 404, "Symbol not found"); };
        if let Some(mn) = mod_opt { if !slot.module.eq_ignore_ascii_case(mn) { return err_resp(404, 404, "Symbol not in module"); } }
        return json_resp(200, rws_hal("rap-symprop", &[json_obj(&[
            ("value", json_escape(&format_rapid_val(&slot.val))),
            ("type", json_escape(&slot.ty)),
        ])]));
    }
    if m == "POST" && action == "set" {
        let raw = form.get("value").map(String::as_str).unwrap_or("");
        let parsed = match parse_rapid_literal(raw) { Ok(v) => v, Err(e) => return err_resp(400, 40223, &e) };
        let Some(slot) = t.runtime.globals.get_mut(&key) else { return err_resp(404, 404, "Symbol not found"); };
        if slot.storage == "CONST" { return err_resp(403, 40230, "Cannot modify CONST symbol"); }
        slot.val = parsed;
        return ok_empty();
    }
    err_resp(405, 405, "Method not allowed")
}

pub fn handle_motion_path(st: &ControllerState, m: &str, rest: &str, q: &HashMap<String, String>) -> RwsResp {
    if m != "GET" { return err_resp(405, 405, "Method not allowed"); }
    let parts: Vec<&str> = rest.split('/').collect();
    if parts.len() == 2 && parts[1] == "jointtarget" {
        let j = st.joints;
        return json_resp(200, rws_hal("jointtarget", &[json_obj(&[
            ("rax_1", json_escape(&fmt_f64(j[0]))), ("rax_2", json_escape(&fmt_f64(j[1]))),
            ("rax_3", json_escape(&fmt_f64(j[2]))), ("rax_4", json_escape(&fmt_f64(j[3]))),
            ("rax_5", json_escape(&fmt_f64(j[4]))), ("rax_6", json_escape(&fmt_f64(j[5]))),
        ])]));
    }
    if parts.len() == 2 && parts[1] == "robtarget" {
        let lookup_tool = |name: &str| -> Option<ToolData> {
            st.tasks.first()?.runtime.globals.get(&name.to_ascii_lowercase()).and_then(|s| val_to_tool(&s.val, &s.name))
        };
        let lookup_wobj = |name: &str| -> Option<WobjData> {
            st.tasks.first()?.runtime.globals.get(&name.to_ascii_lowercase()).and_then(|s| val_to_wobj(&s.val, &s.name))
        };
        let tool = q.get("tool").and_then(|n| if n.eq_ignore_ascii_case("tool0") { Some(ToolData::tool0()) } else { lookup_tool(n) })
            .unwrap_or_else(|| st.active_tool.clone());
        let wobj = q.get("wobj").and_then(|n| if n.eq_ignore_ascii_case("wobj0") { Some(WobjData::wobj0()) } else { lookup_wobj(n) })
            .unwrap_or_else(|| st.active_wobj.clone());
        let tcp = tool0_to_tcp(fk(st.model, st.joints), tool.tframe, wobj.frame());
        let c = conf_of(st.model, st.joints);
        return json_resp(200, rws_hal("robtarget", &[json_obj(&[
            ("x", json_escape(&fmt_f64(tcp.p[0]))), ("y", json_escape(&fmt_f64(tcp.p[1]))), ("z", json_escape(&fmt_f64(tcp.p[2]))),
            ("q1", json_escape(&fmt_f64(tcp.q[0]))), ("q2", json_escape(&fmt_f64(tcp.q[1]))),
            ("q3", json_escape(&fmt_f64(tcp.q[2]))), ("q4", json_escape(&fmt_f64(tcp.q[3]))),
            ("cf1", json_escape(&c[0].to_string())), ("cf4", json_escape(&c[1].to_string())),
            ("cf6", json_escape(&c[2].to_string())), ("cfx", json_escape(&c[3].to_string())),
        ])]));
    }
    err_resp(404, 404, "Motion resource not found")
}

pub fn handle_fileservice(st: &mut ControllerState, m: &str, raw_path: &str, body: &[u8]) -> RwsResp {
    if m == "GET" && raw_path.ends_with('/') {
        let prefix = raw_path.trim_start_matches("/fileservice/").trim_end_matches('/');
        let norm_prefix = if prefix.is_empty() { "$HOME" } else { prefix };
        let items: Vec<String> = st.files.keys().filter_map(|k| {
            let rest = k.strip_prefix(&format!("{norm_prefix}/"))?;
            let name = rest.split('/').next()?;
            Some(json_obj(&[
                ("_title", json_escape(name)),
                ("_type", json_escape(if rest.contains('/') { "fs-dir" } else { "fs-file" })),
                ("_links", json_obj(&[("self", json_obj(&[("href", json_escape(name))]))])),
            ]))
        }).collect();
        return json_resp(200, rws_hal("fileservice", &items));
    }
    let key = normalize_fs_path(raw_path);
    match m {
        "GET" => match st.files.get(&key) {
            Some(data) => {
                let mut h = HashMap::new();
                h.insert("Content-Type".into(), "text/plain; charset=utf-8".into());
                RwsResp { status: 200, headers: h, body: data.clone() }
            }
            None => err_resp(404, 404, &format!("File not found: {key}")),
        },
        "PUT" => { st.files.insert(key, body.to_vec()); ok_empty() }
        "DELETE" => if st.files.remove(&key).is_some() { ok_empty() } else { err_resp(404, 404, "File not found") },
        _ => err_resp(405, 405, "Method not allowed"),
    }
}
