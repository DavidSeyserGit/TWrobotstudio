//! ABB IRC5 RWS 1.0 HTTP router: panel, mastership, RMMP, execution, I/O, elog, and subscriptions.

use std::collections::HashMap;

use crate::json_util::{fmt_f64, json_escape, json_obj, parse_form, parse_query, pct_decode, rws_hal, rws_status};
use crate::rws_rapid::{handle_fileservice, handle_motion_path, handle_symbol_data, handle_symbol_search, handle_task_path};
use crate::state::{ControllerState, elog_json};

pub struct RwsResp {
    pub status: u16,
    pub headers: HashMap<String, String>,
    pub body: Vec<u8>,
}

pub fn json_resp(status: u16, body: String) -> RwsResp {
    let mut headers = HashMap::new();
    headers.insert("Content-Type".into(), "application/hal+json; charset=utf-8".into());
    RwsResp { status, headers, body: body.into_bytes() }
}

pub fn ok_empty() -> RwsResp { RwsResp { status: 204, headers: HashMap::new(), body: Vec::new() } }
pub fn err_resp(status: u16, code: i32, msg: &str) -> RwsResp { json_resp(status, rws_status(code, msg)) }

pub fn handle_rws(
    st: &mut ControllerState,
    method: &str,
    raw_path: &str,
    body: &[u8],
    headers: &HashMap<String, String>,
) -> RwsResp {
    let (path_part, query_part) = raw_path.split_once('?').unwrap_or((raw_path, ""));
    let path = path_part.trim_end_matches('/');
    let q = parse_query(query_part);
    let m = method.to_ascii_uppercase();

    if m == "POST" && !path.starts_with("/fileservice") {
        let ct = headers.iter().find(|(k, _)| k.eq_ignore_ascii_case("content-type")).map(|(_, v)| v.as_str()).unwrap_or("");
        if !ct.to_ascii_lowercase().contains("application/x-www-form-urlencoded") {
            return err_resp(415, -1073445880, "Unsupported Media Type: IRC5 RWS POST requires application/x-www-form-urlencoded");
        }
    }
    let form_pairs = if m == "POST" || m == "PUT" { parse_form(&String::from_utf8_lossy(body)) } else { Vec::new() };
    let form_map: HashMap<String, String> = form_pairs.iter().cloned().collect();
    let action = q.get("action").map(String::as_str).unwrap_or("");

    if path.starts_with("/fileservice") { return handle_fileservice(st, &m, path_part, body); }

    if path == "/subscription" && m == "POST" {
        let mut resources: Vec<String> = form_pairs.iter()
            .filter(|(k, v)| k != "resources" && !k.ends_with("-p") && v.starts_with('/'))
            .map(|(_, v)| v.clone()).collect();
        if resources.is_empty() {
            resources = vec![
                "/rw/panel/opmode".into(), "/rw/panel/ctrlstate".into(), "/rw/panel/speedratio".into(),
                "/rw/rapid/execution".into(), "/rw/rapid/tasks/T_ROB1/pcp".into(),
                "/rw/motionsystem/mechunits/ROB_1/jointtarget".into(), "/rw/elog/0".into(),
            ];
        }
        let gid = st.subs.create(resources, st.initial_sub_events());
        let mut resp = json_resp(201, json_obj(&[("group", json_escape(&gid)), ("location", json_escape(&format!("/poll/{gid}")))]));
        resp.headers.insert("Location".into(), format!("/poll/{gid}"));
        resp.headers.insert("X-RWS-Sub-Group".into(), gid);
        return resp;
    }
    if let Some(gid) = path.strip_prefix("/subscription/") {
        if m == "DELETE" { return if st.subs.remove(gid) { ok_empty() } else { err_resp(404, 404, "Subscription not found") }; }
        if m == "PUT" {
            let res: Vec<String> = form_pairs.iter().filter(|(k, v)| k != "resources" && !k.ends_with("-p") && v.starts_with('/')).map(|(_, v)| v.clone()).collect();
            return if st.subs.update(gid, res) { ok_empty() } else { err_resp(404, 404, "Subscription not found") };
        }
    }

    match (m.as_str(), path) {
        ("GET", "/rw/system") => return json_resp(200, rws_hal("system", &[json_obj(&[
            ("name", json_escape(&st.system_name)),
            ("rwversion", json_escape("6.15.05 (Native Rust VC)")),
            ("rwversionname", json_escape(&format!("{} Virtual IRC5", st.model.name))),
            ("robot_model", json_escape(st.model.id)),
            ("virtual", "true".into()),
        ])])),
        ("GET", "/rw/panel/opmode") => return json_resp(200, rws_hal("opmode", &[json_obj(&[("opmode", json_escape(&st.opmode))])])),
        ("GET", "/rw/panel/ctrlstate") => return json_resp(200, rws_hal("ctrlstate", &[json_obj(&[("ctrlstate", json_escape(&st.ctrlstate))])])),
        ("POST", "/rw/panel/ctrlstate") if action == "setctrlstate" => {
            let next = form_map.get("ctrl-state").map(String::as_str).unwrap_or("");
            if next == "motoron" && st.opmode != "AUTO" { return err_resp(403, -1073445864, "Motors ON remotely requires AUTO mode"); }
            if matches!(next, "motoron" | "motoroff") {
                st.ctrlstate = next.into();
                if next == "motoroff" { st.execstate = "stopped".into(); st.active_motion = None; }
                st.log_event(2, 1, 10020, "Controller State Changed", &format!("Motors set to {next}"));
                st.publish_panel(); st.publish_exec_and_pp();
                return ok_empty();
            }
            return err_resp(400, -1073445870, "Invalid ctrl-state");
        }
        ("GET", "/rw/panel/speedratio") => return json_resp(200, rws_hal("speedratio", &[json_obj(&[("speedratio", json_escape(&st.speedratio.to_string()))])])),
        ("POST", "/rw/panel/speedratio") if action == "setspeedratio" => {
            if let Some(v) = form_map.get("speed-ratio").and_then(|s| s.parse::<u8>().ok()).filter(|&v| v <= 100) {
                st.speedratio = v; st.publish_panel(); return ok_empty();
            }
            return err_resp(400, -1073445871, "speed-ratio must be 0..100");
        }
        ("POST", "/rw/mastership") => {
            if action == "request" {
                if st.opmode.starts_with("MAN") && !st.rmmp_granted { return err_resp(403, -1073445860, "Write access denied in manual mode (RMMP required)"); }
                st.mastership = true; return ok_empty();
            }
            if action == "release" { st.mastership = false; return ok_empty(); }
        }
        ("POST", "/users/rmmp") => { st.rmmp_granted = true; return ok_empty(); }
        ("GET", "/rw/tpwrite") => {
            let items: Vec<String> = st.tp_log.iter().map(|l| json_obj(&[("text", json_escape(l))])).collect();
            return json_resp(200, rws_hal("tpwrite", &items));
        }
        _ => {}
    }

    if path == "/rw/rapid/execution" {
        if m == "GET" {
            return json_resp(200, rws_hal("rap-execution", &[json_obj(&[
                ("ctrlexecstate", json_escape(&st.execstate)), ("cycle", json_escape(&st.cycle)),
            ])]));
        }
        if m == "POST" {
            match action {
                "start" => {
                    if st.opmode != "AUTO" { return err_resp(403, -1073445864, "Cannot start remotely outside AUTO mode"); }
                    if st.ctrlstate != "motoron" { return err_resp(403, -1073445863, "Motors must be ON to start"); }
                    if let Some(c) = form_map.get("cycle") { st.cycle = c.clone(); }
                    if let Some(t1) = st.tasks.first_mut() { if t1.runtime.is_finished() { let _ = t1.runtime.reset_pp_to_main(); } }
                    st.execstate = "running".into();
                    st.log_event(5, 1, 40100, "Program Started", "Task T_ROB1 execution started");
                    st.publish_exec_and_pp();
                    return ok_empty();
                }
                "stop" => {
                    st.execstate = "stopped".into(); st.active_motion = None;
                    st.log_event(5, 1, 40102, "Program Stopped", "Execution stopped by operator");
                    st.publish_exec_and_pp();
                    return ok_empty();
                }
                "resetpp" => {
                    if st.execstate == "running" { return err_resp(403, -1073445862, "Cannot reset PP while running"); }
                    st.active_motion = None;
                    if let Some(t1) = st.tasks.first_mut() { if let Err(e) = t1.runtime.reset_pp_to_main() { return err_resp(400, 40220, &e); } }
                    st.publish_exec_and_pp();
                    return ok_empty();
                }
                "setpp" => {
                    let routine = form_map.get("routine").map(String::as_str).unwrap_or("main");
                    if let Some(t1) = st.tasks.first_mut() { if let Err(e) = t1.runtime.set_pp(routine) { return err_resp(400, 40220, &e); } }
                    st.publish_exec_and_pp();
                    return ok_empty();
                }
                _ => {}
            }
        }
    }

    if path == "/rw/rapid/tasks" && m == "GET" {
        let items: Vec<String> = st.tasks.iter().map(|t| json_obj(&[
            ("name", json_escape(&t.name)), ("type", json_escape(&t.task_type)),
            ("taskstate", json_escape(if st.execstate == "running" { "started" } else { "ready" })),
        ])).collect();
        return json_resp(200, rws_hal("rap-tasks", &items));
    }
    if let Some(rest) = path.strip_prefix("/rw/rapid/tasks/") { return handle_task_path(st, &m, rest, action, &form_map); }
    if path == "/rw/rapid/symbol/search" && m == "POST" { return handle_symbol_search(st, &form_map); }
    if let Some(rest) = path.strip_prefix("/rw/rapid/symbol/data/RAPID/") { return handle_symbol_data(st, &m, rest, action, &form_map); }
    if let Some(rest) = path.strip_prefix("/rw/motionsystem/mechunits/") { return handle_motion_path(st, &m, rest, &q); }

    if path == "/rw/iosystem/signals" && m == "GET" {
        let items: Vec<String> = st.io.values().map(|s| json_obj(&[
            ("_type", json_escape("ios-signal")), ("name", json_escape(&s.name)), ("type", json_escape(&s.sig_type)),
            ("lvalue", json_escape(&fmt_f64(s.value))), ("lstate", json_escape(if s.simulated { "simulated" } else { "not simulated" })),
            ("category", json_escape(&s.category)), ("device", json_escape(&s.device)),
        ])).collect();
        return json_resp(200, rws_hal("ios-signals", &items));
    }
    if let Some(sig_enc) = path.strip_prefix("/rw/iosystem/signals/") {
        let sig_name = pct_decode(sig_enc);
        if m == "POST" && action == "set" {
            let val = form_map.get("lvalue").and_then(|s| s.parse::<f64>().ok()).unwrap_or(0.0);
            return match st.set_io_value(&sig_name, val, false) { Ok(()) => ok_empty(), Err(e) => err_resp(403, -1073445850, &e) };
        }
        if m == "GET" {
            if let Some(s) = st.io.get(&sig_name.to_ascii_lowercase()) {
                return json_resp(200, rws_hal("ios-signal", &[json_obj(&[
                    ("name", json_escape(&s.name)), ("type", json_escape(&s.sig_type)), ("lvalue", json_escape(&fmt_f64(s.value))),
                ])]));
            }
            return err_resp(404, 404, "Signal not found");
        }
    }

    if let Some(dom_str) = path.strip_prefix("/rw/elog/") {
        if m == "GET" {
            let dom: u8 = dom_str.parse().unwrap_or(0);
            let items: Vec<String> = st.elog.iter().filter(|e| dom == 0 || e.domain == dom).map(elog_json).collect();
            return json_resp(200, rws_hal("elog", &items));
        }
    }
    if path == "/rw/elog" && m == "POST" && action == "clear" { st.elog.clear(); return ok_empty(); }

    err_resp(404, 404, &format!("Unknown RWS endpoint: {m} {path}"))
}
