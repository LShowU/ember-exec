//! Stateful named sessions (pwsh + python), with idle GC.
//!
//! Session metadata (last-used / call count) lives in atomics so the manager can
//! inspect and prune sessions without ever taking a worker lock — a blocking
//! lock inside an async context would panic.

use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::Mutex as AsyncMutex;

use crate::python::{RunOpts, WarmPythonWorker};
use crate::pwsh::{RunOpts as PwshRunOpts, WarmPwshWorker};

const SESSION_IDLE_TTL: Duration = Duration::from_secs(10 * 60);
const MAX_NAMED_SESSIONS: usize = 8;

fn normalize(name: &str) -> String {
    let mut s: String = name
        .trim()
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '_' || c == '.' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if s.chars().count() > 48 {
        s = s.chars().take(48).collect();
    }
    s
}

struct PwshSession {
    worker: Arc<AsyncMutex<WarmPwshWorker>>,
    last_used: Arc<AtomicU64>,
    calls: Arc<AtomicU64>,
}

struct PythonSession {
    worker: Arc<AsyncMutex<WarmPythonWorker>>,
    last_used: Arc<AtomicU64>,
    calls: Arc<AtomicU64>,
}

fn now_secs() -> u64 {
    crate::output::now_ms() as u64 / 1000
}

#[derive(Default)]
pub struct SessionManager {
    pwsh: HashMap<String, PwshSession>,
    python: HashMap<String, PythonSession>,
    pub hits: u64,
}

impl SessionManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn gc(&mut self) {
        let now = now_secs();
        let ttl = SESSION_IDLE_TTL.as_secs();
        let mut stale: Vec<String> = Vec::new();
        for (name, s) in self.pwsh.iter() {
            if now.saturating_sub(s.last_used.load(Ordering::SeqCst)) > ttl {
                stale.push(name.clone());
            }
        }
        for name in stale {
            if let Some(s) = self.pwsh.remove(&name) {
                s.worker.lock().await.dispose();
            }
        }
        let mut stale: Vec<String> = Vec::new();
        for (name, s) in self.python.iter() {
            if now.saturating_sub(s.last_used.load(Ordering::SeqCst)) > ttl {
                stale.push(name.clone());
            }
        }
        for name in stale {
            if let Some(s) = self.python.remove(&name) {
                s.worker.lock().await.dispose();
            }
        }
    }

    fn evict_pwsh(&mut self, incoming: &str) {
        if self.pwsh.len() < MAX_NAMED_SESSIONS || self.pwsh.contains_key(incoming) {
            return;
        }
        let mut oldest: Option<(String, u64)> = None;
        for (k, v) in self.pwsh.iter() {
            let ts = v.last_used.load(Ordering::SeqCst);
            if oldest.is_none() || ts < oldest.as_ref().unwrap().1 {
                oldest = Some((k.clone(), ts));
            }
        }
        if let Some((k, _)) = oldest {
            if let Some(s) = self.pwsh.remove(&k) {
                // best-effort kill; the worker will be dropped
                if let Ok(mut g) = s.worker.try_lock() {
                    g.dispose();
                }
            }
        }
    }

    fn evict_python(&mut self, incoming: &str) {
        if self.python.len() < MAX_NAMED_SESSIONS || self.python.contains_key(incoming) {
            return;
        }
        let mut oldest: Option<(String, u64)> = None;
        for (k, v) in self.python.iter() {
            let ts = v.last_used.load(Ordering::SeqCst);
            if oldest.is_none() || ts < oldest.as_ref().unwrap().1 {
                oldest = Some((k.clone(), ts));
            }
        }
        if let Some((k, _)) = oldest {
            if let Some(s) = self.python.remove(&k) {
                if let Ok(mut g) = s.worker.try_lock() {
                    g.dispose();
                }
            }
        }
    }

    pub async fn run_pwsh(
        &mut self,
        raw_name: &str,
        code: &str,
        opts: PwshRunOpts,
        bin: &str,
        reset: bool,
    ) -> Value {
        let name = normalize(raw_name);
        if name.is_empty() {
            return json!({"ok": false, "error": "Invalid session name"});
        }
        if reset {
            if let Some(s) = self.pwsh.remove(&name) {
                s.worker.lock().await.dispose();
            }
        }
        self.evict_pwsh(&name);
        let entry = match self.pwsh.get(&name) {
            Some(s) => {
                self.hits += 1;
                Some((s.worker.clone(), s.last_used.clone(), s.calls.clone()))
            }
            None => None,
        };
        let (worker, last_used, calls) = match entry {
            Some(x) => x,
            None => {
                let w = Arc::new(AsyncMutex::new(WarmPwshWorker::spawn(bin)));
                let lu = Arc::new(AtomicU64::new(now_secs()));
                let c = Arc::new(AtomicU64::new(0));
                self.pwsh.insert(
                    name.clone(),
                    PwshSession {
                        worker: w.clone(),
                        last_used: lu.clone(),
                        calls: c.clone(),
                    },
                );
                (w, lu, c)
            }
        };
        calls.fetch_add(1, Ordering::SeqCst);
        last_used.store(now_secs(), Ordering::SeqCst);
        let mut guard = worker.lock().await;
        let _ = guard.wait_ready(8000).await;
        let mut o = opts;
        o.session_name = Some(name.clone());
        let res = guard.run(code, &o).await;
        last_used.store(now_secs(), Ordering::SeqCst);
        res
    }

    pub async fn run_python(
        &mut self,
        raw_name: &str,
        code: &str,
        opts: RunOpts,
        python_bin: &str,
        reset: bool,
    ) -> Value {
        let name = normalize(raw_name);
        if name.is_empty() {
            return json!({"ok": false, "error": "Invalid session name"});
        }
        if reset {
            if let Some(s) = self.python.remove(&name) {
                s.worker.lock().await.dispose();
            }
        }
        self.evict_python(&name);
        let entry = match self.python.get(&name) {
            Some(s) => {
                self.hits += 1;
                Some((s.worker.clone(), s.last_used.clone(), s.calls.clone()))
            }
            None => None,
        };
        let (worker, last_used, calls) = match entry {
            Some(x) => x,
            None => {
                let w = Arc::new(AsyncMutex::new(WarmPythonWorker::spawn(python_bin, true)));
                let lu = Arc::new(AtomicU64::new(now_secs()));
                let c = Arc::new(AtomicU64::new(0));
                self.python.insert(
                    name.clone(),
                    PythonSession {
                        worker: w.clone(),
                        last_used: lu.clone(),
                        calls: c.clone(),
                    },
                );
                (w, lu, c)
            }
        };
        calls.fetch_add(1, Ordering::SeqCst);
        last_used.store(now_secs(), Ordering::SeqCst);
        let mut guard = worker.lock().await;
        let _ = guard.wait_ready(8000).await;
        let mut o = opts;
        o.session_name = Some(name.clone());
        let res = guard.run(code, &o).await;
        last_used.store(now_secs(), Ordering::SeqCst);
        res
    }

    pub async fn close_pwsh(&mut self, raw_name: &str) -> Value {
        let name = normalize(raw_name);
        match self.pwsh.remove(&name) {
            Some(s) => {
                s.worker.lock().await.dispose();
                json!({"ok": true, "op": "session_close", "session": name, "existed": true})
            }
            None => json!({"ok": true, "op": "session_close", "session": name, "existed": false}),
        }
    }

    pub async fn close_python(&mut self, raw_name: &str) -> Value {
        let name = normalize(raw_name);
        match self.python.remove(&name) {
            Some(s) => {
                s.worker.lock().await.dispose();
                json!({"ok": true, "op": "session_close", "session": name, "existed": true})
            }
            None => json!({"ok": true, "op": "session_close", "session": name, "existed": false}),
        }
    }

    pub fn list(&self) -> Value {
        let now = now_secs();
        let mut out: Vec<Value> = Vec::new();
        for (name, s) in self.pwsh.iter() {
            out.push(json!({
                "session": name,
                "lang": "pwsh",
                "calls": s.calls.load(Ordering::SeqCst),
                "idleSec": now.saturating_sub(s.last_used.load(Ordering::SeqCst)),
            }));
        }
        for (name, s) in self.python.iter() {
            out.push(json!({
                "session": name,
                "lang": "python",
                "calls": s.calls.load(Ordering::SeqCst),
                "idleSec": now.saturating_sub(s.last_used.load(Ordering::SeqCst)),
            }));
        }
        json!({"ok": true, "op": "sessions", "count": out.len(), "sessions": out})
    }

    pub async fn dispose_all(&mut self) {
        let pw: Vec<PwshSession> = self.pwsh.drain().map(|(_, v)| v).collect();
        for s in pw {
            s.worker.lock().await.dispose();
        }
        let py: Vec<PythonSession> = self.python.drain().map(|(_, v)| v).collect();
        for s in py {
            s.worker.lock().await.dispose();
        }
    }
}
