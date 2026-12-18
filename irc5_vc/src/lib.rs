#![allow(dead_code)]
//! PyO3 entrypoint for `irc5_vc` — compact native Rust ABB IRC5 Virtual Controller.

mod json_util;
mod kinematics;
mod math;
mod motion;
mod rapid_ast;
mod rapid_builtins;
mod rapid_lexer;
mod rapid_parser;
mod rapid_val;
mod runtime;
mod runtime_call;
mod runtime_eval;
mod rws;
mod rws_rapid;
mod snapshot;
mod state;
mod subs;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use pyo3::exceptions::PyRuntimeError;
use pyo3::prelude::*;
use pyo3::types::{PyBytes, PyDict, PyList};

use crate::kinematics::{MODELS, find_model};
use crate::rws::handle_rws;
use crate::state::ControllerState;
use crate::subs::SubscriptionHub;

#[pyclass]
pub struct VirtualController {
    state: Arc<Mutex<ControllerState>>,
    subs: Arc<SubscriptionHub>,
    alive: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
}

#[pymethods]
impl VirtualController {
    #[new]
    #[pyo3(signature = (model="IRB_2400_16", programs_dir=None))]
    fn new(model: &str, programs_dir: Option<String>) -> Self {
        let pdir = programs_dir.map(PathBuf::from);
        let st = ControllerState::new(model, pdir.as_deref());
        let subs = st.subs.clone();
        let state = Arc::new(Mutex::new(st));
        let alive = Arc::new(AtomicBool::new(true));

        let st_bg = state.clone();
        let alive_bg = alive.clone();
        let worker = thread::spawn(move || {
            let mut last = Instant::now();
            while alive_bg.load(Ordering::Relaxed) {
                thread::sleep(Duration::from_millis(25)); // 40 Hz real-time motion/VM tick
                let now = Instant::now();
                let dt = (now - last).as_secs_f64().clamp(0.001, 0.1);
                last = now;
                if let Ok(mut guard) = st_bg.lock() {
                    guard.tick(dt);
                }
            }
        });
        Self { state, subs, alive, worker: Some(worker) }
    }

    /// Dispatch an ABB IRC5 RWS 1.0 HTTP request in-process -> `(status, headers, body_bytes)`.
    #[pyo3(signature = (method, path, body=None, headers=None))]
    fn request<'py>(
        &self,
        py: Python<'py>,
        method: &str,
        path: &str,
        body: Option<&[u8]>,
        headers: Option<HashMap<String, String>>,
    ) -> PyResult<(u16, HashMap<String, String>, Bound<'py, PyBytes>)> {
        let hdrs = headers.unwrap_or_default();
        let body_bytes = body.unwrap_or(&[]);
        let resp = py.detach(|| {
            let mut guard = self.state.lock().unwrap();
            handle_rws(&mut guard, method, path, body_bytes, &hdrs)
        });
        Ok((resp.status, resp.headers, PyBytes::new(py, &resp.body)))
    }

    /// Create an RWS subscription group for the given resource URIs -> `group_id`.
    fn subscribe(&self, resources: Vec<String>) -> String {
        let initial = self.state.lock().unwrap().initial_sub_events();
        self.subs.create(resources, initial)
    }

    /// Remove an active RWS subscription group.
    fn unsubscribe(&self, group_id: &str) -> bool {
        self.subs.remove(group_id)
    }

    /// Wait up to `timeout_ms` for the next batched RWS event JSON (releases the Python GIL).
    #[pyo3(signature = (group_id, timeout_ms=1000))]
    fn poll_event(&self, py: Python<'_>, group_id: &str, timeout_ms: u64) -> Option<String> {
        let gid = group_id.to_string();
        let subs = self.subs.clone();
        py.detach(move || subs.poll(&gid, timeout_ms))
    }

    /// Switch virtual controller key switch: `"AUTO"`, `"MANR"`, or `"MANF"`.
    fn set_opmode(&self, mode: &str) -> PyResult<()> {
        let m = mode.trim().to_ascii_uppercase();
        if !matches!(m.as_str(), "AUTO" | "MANR" | "MANF") {
            return Err(PyRuntimeError::new_err("opmode must be AUTO, MANR, or MANF"));
        }
        let mut st = self.state.lock().unwrap();
        st.opmode = m.clone();
        if m != "AUTO" && st.execstate == "running" {
            st.execstate = "stopped".into();
            st.active_motion = None;
        }
        st.log_event(2, 1, 10015, "Operating Mode Changed", &format!("Key switch set to {m}"));
        st.publish_panel();
        st.publish_exec_and_pp();
        Ok(())
    }

    /// Simulate safety chain: `"ok"`, `"guardstop"`, or `"emergencystop"`.
    fn set_safety(&self, state: &str) -> PyResult<()> {
        let mut st = self.state.lock().unwrap();
        match state.trim().to_ascii_lowercase().as_str() {
            "ok" | "reset" => {
                st.ctrlstate = "motoroff".into();
                st.log_event(2, 1, 10025, "Safety Chain Reset", "Safety stops cleared; ready for Motors ON");
            }
            "guardstop" => {
                st.ctrlstate = "guardstop".into();
                st.execstate = "stopped".into();
                st.active_motion = None;
                st.log_event(2, 2, 20012, "Auto Stop / Guard Stop", "Cell safety door opened");
            }
            "emergencystop" | "estop" => {
                st.ctrlstate = "emergencystop".into();
                st.execstate = "stopped".into();
                st.active_motion = None;
                st.log_event(2, 3, 20011, "Emergency Stop Active", "Virtual E-Stop button pressed");
            }
            _ => return Err(PyRuntimeError::new_err("safety must be ok, guardstop, or emergencystop")),
        }
        st.publish_panel();
        st.publish_exec_and_pp();
        Ok(())
    }

    /// Simulate any I/O signal (including DI/AI/GI inputs) from the virtual operator panel.
    fn set_input_signal(&self, name: &str, value: f64) -> PyResult<()> {
        self.state.lock().unwrap().set_io_value(name, value, true).map_err(PyRuntimeError::new_err)
    }

    /// Incrementally jog the virtual robot (`mode`: `"joint"`, `"base"`, or `"tool"`).
    fn jog(&self, mode: &str, deltas: [f64; 6]) -> PyResult<[f64; 6]> {
        self.state.lock().unwrap().jog(mode, deltas).map_err(PyRuntimeError::new_err)
    }

    /// Switch the simulated ABB robot kinematics profile (e.g. `IRB_2400_16`, `IRB_4600_60`).
    fn set_model(&self, model_id: &str) -> PyResult<String> {
        let m = find_model(model_id);
        let mut st = self.state.lock().unwrap();
        st.execstate = "stopped".into();
        st.active_motion = None;
        st.model = m;
        st.system_name = format!("VC_{}", m.id);
        st.joints = [0.0, 0.0, 0.0, 0.0, 30.0, 0.0];
        st.publish_panel();
        st.publish_exec_and_pp();
        st.publish_motion();
        st.log_event(3, 1, 10012, "Robot Model Changed", &format!("Switched virtual manipulator to {}", m.name));
        Ok(m.id.to_string())
    }

    /// Set virtual time multiplier (1.0 = real-time, up to 64x for fast-forwarding long jobs).
    fn set_time_scale(&self, scale: f64) -> f64 {
        let mut st = self.state.lock().unwrap();
        st.time_scale = scale.clamp(0.1, 64.0);
        st.time_scale
    }

    /// Return a fast JSON snapshot of live telemetry (joints, TCP, tool, wobj, PP, panel, TPWrite).
    fn live_telemetry(&self) -> String {
        snapshot::telemetry_json(&self.state.lock().unwrap())
    }

    /// Export entire virtual controller state as a DEFLATE-compressed `.irc5vc` binary blob.
    fn export_snapshot<'py>(&self, py: Python<'py>) -> PyResult<Bound<'py, PyBytes>> {
        let data = snapshot::export_compressed(&self.state.lock().unwrap()).map_err(PyRuntimeError::new_err)?;
        Ok(PyBytes::new(py, &data))
    }

    /// Restore entire virtual controller state from a compressed `.irc5vc` binary blob.
    fn import_snapshot(&self, data: &[u8]) -> PyResult<()> {
        snapshot::import_compressed(&mut self.state.lock().unwrap(), data).map_err(PyRuntimeError::new_err)
    }

    /// Stop the background real-time tick thread cleanly.
    fn close(&mut self) {
        self.alive.store(false, Ordering::Relaxed);
        if let Some(h) = self.worker.take() {
            let _ = h.join();
        }
    }
}

impl Drop for VirtualController {
    fn drop(&mut self) {
        self.close();
    }
}

#[pyfunction]
fn version() -> &'static str { "0.1.0" }

#[pyfunction]
fn models<'py>(py: Python<'py>) -> PyResult<Bound<'py, PyList>> {
    let list = PyList::empty(py);
    for m in MODELS {
        let d = PyDict::new(py);
        d.set_item("id", m.id)?;
        d.set_item("name", m.name)?;
        d.set_item("payload_kg", m.payload_kg)?;
        d.set_item("reach_mm", m.reach_mm)?;
        d.set_item("a1", m.a1)?;
        d.set_item("d1", m.d1)?;
        d.set_item("a2", m.a2)?;
        d.set_item("a3", m.a3)?;
        d.set_item("d4", m.d4)?;
        d.set_item("d6", m.d6)?;
        list.append(d)?;
    }
    Ok(list)
}

#[pymodule]
fn irc5_vc(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_class::<VirtualController>()?;
    m.add_function(wrap_pyfunction!(version, m)?)?;
    m.add_function(wrap_pyfunction!(models, m)?)?;
    Ok(())
}
