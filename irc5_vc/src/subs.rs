//! ABB IRC5 RWS `/subscription` event hub with coalesced live push & Condvar wakeups.

use std::collections::{HashMap, VecDeque};
use std::sync::{Condvar, Mutex};
use std::time::Duration;

use crate::json_util::{json_arr, json_escape, json_obj};

const MAX_QUEUE: usize = 64;

#[derive(Clone, Debug)]
pub struct SubEvent {
    pub uri: String,
    pub title: String,
    pub data_json: String,
}

struct SubGroup {
    resources: Vec<String>,
    queue: VecDeque<SubEvent>,
    seq: u64,
}

impl SubGroup {
    fn matches(&self, uri: &str) -> bool {
        let u = uri.to_ascii_lowercase();
        self.resources.iter().any(|r| {
            let rl = r.to_ascii_lowercase();
            rl == "*" || rl == u || u.starts_with(&format!("{rl}/")) || rl.starts_with(&format!("{u};"))
        })
    }

    fn push(&mut self, ev: SubEvent) {
        // Coalesce high-frequency resource updates (e.g. jointtarget / robtarget / pcp)
        if let Some(existing) = self.queue.iter_mut().find(|e| e.uri == ev.uri) {
            *existing = ev;
            return;
        }
        if self.queue.len() >= MAX_QUEUE {
            self.queue.pop_front();
        }
        self.queue.push_back(ev);
    }
}

pub struct SubscriptionHub {
    groups: Mutex<HashMap<String, SubGroup>>,
    next_id: Mutex<u64>,
    cv: Condvar,
}

impl SubscriptionHub {
    pub fn new() -> Self {
        Self { groups: Mutex::new(HashMap::new()), next_id: Mutex::new(1), cv: Condvar::new() }
    }

    pub fn create(&self, resources: Vec<String>, initial: Vec<SubEvent>) -> String {
        let mut nid = self.next_id.lock().unwrap();
        let id = nid.to_string();
        *nid += 1;
        drop(nid);

        let mut grp = SubGroup { resources, queue: VecDeque::new(), seq: 0 };
        for ev in initial {
            if grp.matches(&ev.uri) { grp.push(ev); }
        }
        self.groups.lock().unwrap().insert(id.clone(), grp);
        self.cv.notify_all();
        id
    }

    pub fn update(&self, group_id: &str, resources: Vec<String>) -> bool {
        let mut guard = self.groups.lock().unwrap();
        if let Some(g) = guard.get_mut(group_id) {
            for r in resources {
                if !g.resources.contains(&r) { g.resources.push(r); }
            }
            true
        } else {
            false
        }
    }

    pub fn remove(&self, group_id: &str) -> bool {
        let removed = self.groups.lock().unwrap().remove(group_id).is_some();
        self.cv.notify_all();
        removed
    }

    pub fn publish(&self, uri: &str, title: &str, data_json: String) {
        let mut guard = self.groups.lock().unwrap();
        let mut any = false;
        for grp in guard.values_mut() {
            if grp.matches(uri) {
                grp.push(SubEvent { uri: uri.into(), title: title.into(), data_json: data_json.clone() });
                any = true;
            }
        }
        drop(guard);
        if any { self.cv.notify_all(); }
    }

    /// Block until at least one event is ready for `group_id` or `timeout_ms` elapses.
    pub fn poll(&self, group_id: &str, timeout_ms: u64) -> Option<String> {
        let mut guard = self.groups.lock().unwrap();
        let timeout = Duration::from_millis(timeout_ms.max(1));
        loop {
            match guard.get_mut(group_id) {
                None => return None,
                Some(grp) if !grp.queue.is_empty() => {
                    grp.seq += 1;
                    let seq = grp.seq;
                    let events: Vec<String> = grp.queue.drain(..).map(|e| {
                        json_obj(&[
                            ("uri", json_escape(&e.uri)),
                            ("title", json_escape(&e.title)),
                            ("data", e.data_json),
                        ])
                    }).collect();
                    return Some(json_obj(&[
                        ("group", json_escape(group_id)),
                        ("seq", seq.to_string()),
                        ("events", json_arr(&events)),
                    ]));
                }
                Some(_) => {
                    let (g, res) = self.cv.wait_timeout(guard, timeout).unwrap();
                    guard = g;
                    if res.timed_out() { return None; }
                }
            }
        }
    }
}
