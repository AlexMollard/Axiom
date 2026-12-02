use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AxiomConfigFile {
    pub vault: String,
    pub backup_dir: String,
    pub port: u16,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackendStatus {
    pub mode: String,
    pub healthy: bool,
    pub port: u16,
    pub base_url: String,
    pub config_path: String,
    pub config_id: String,
    pub vault_path: String,
    pub vault_name: String,
    pub backup_dir: String,
    pub pid: Option<u32>,
    pub uptime_seconds: Option<f64>,
    pub app_version: Option<String>,
    pub version_mismatch: bool,
    pub error: Option<String>,
}

const REQUIRED_BACKEND_API_VERSION: u32 = 2;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HealthResponse {
    ok: bool,
    api_version: Option<u32>,
    app_version: Option<String>,
    pid: Option<u32>,
    config_id: Option<String>,
    uptime_seconds: Option<f64>,
}

pub fn strip_verbatim_prefix(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = raw.strip_prefix(r"\\?\") {
        return PathBuf::from(rest);
    }
    path.to_path_buf()
}

pub fn canonicalize_config_path(requested: &Path) -> Result<PathBuf, String> {
    let abs = if requested.is_absolute() {
        requested.to_path_buf()
    } else {
        std::env::current_dir()
            .map_err(|e| format!("Failed to read working directory: {e}"))?
            .join(requested)
    };
    match fs::canonicalize(&abs) {
        Ok(canon) => Ok(strip_verbatim_prefix(&canon)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let parent = abs
                .parent()
                .ok_or_else(|| "Config path has no parent directory.".to_string())?;
            let name = abs
                .file_name()
                .ok_or_else(|| "Config path has no file name.".to_string())?;
            let canon_parent = fs::canonicalize(parent)
                .map_err(|pe| format!("Config parent directory does not exist: {pe}"))?;
            Ok(strip_verbatim_prefix(&canon_parent).join(name))
        }
        Err(e) => Err(format!("Could not resolve config path: {e}")),
    }
}

pub fn compute_config_id(canonical_config_path: &Path) -> String {
    let lower = canonical_config_path.to_string_lossy().to_lowercase();
    let mut hasher = Sha256::new();
    hasher.update(lower.as_bytes());
    let digest = hex::encode(hasher.finalize());
    digest[..16].to_ascii_uppercase()
}

pub fn resolve_config_path(cli_override: Option<PathBuf>) -> Result<PathBuf, String> {
    if let Some(p) = cli_override {
        return canonicalize_config_path(&p);
    }
    let mut args = std::env::args_os().skip(1);
    while let Some(arg) = args.next() {
        let s = arg.to_string_lossy();
        if s == "--config" {
            if let Some(val) = args.next() {
                return canonicalize_config_path(Path::new(&val));
            }
        } else if let Some(val) = s.strip_prefix("--config=") {
            return canonicalize_config_path(Path::new(val));
        }
    }
    for name in ["AXIOM_CONFIG", "SHARED_BRAIN_CONFIG"] {
        if let Ok(env_path) = std::env::var(name) {
            if !env_path.trim().is_empty() {
                return canonicalize_config_path(Path::new(env_path.trim()));
            }
        }
    }
    if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
        if !local_app_data.trim().is_empty() {
            return canonicalize_config_path(
                &PathBuf::from(local_app_data).join("Axiom").join("config.json"),
            );
        }
    }
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .map_err(|_| "Could not locate user profile directory for Axiom config.".to_string())?;
    canonicalize_config_path(&PathBuf::from(home).join(".config").join("Axiom").join("config.json"))
}

pub fn parse_axiom_config(config_path: &Path) -> Result<AxiomConfigFile, String> {
    let raw = fs::read_to_string(config_path)
        .map_err(|e| format!("Could not read Axiom config at {}: {e}", config_path.display()))?;
    serde_json::from_str::<AxiomConfigFile>(&raw)
        .map_err(|e| format!("Invalid Axiom config JSON: {e}"))
}

fn find_app_root() -> Option<PathBuf> {
    if let Ok(env_root) = std::env::var("AXIOM_ROOT") {
        let candidate = PathBuf::from(env_root);
        if candidate.join("src").join("server.mjs").is_file() {
            return Some(candidate);
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            if dir.join("src").join("server.mjs").is_file() {
                return Some(dir.to_path_buf());
            }
        }
        for ancestor in exe.ancestors() {
            if ancestor.join("src").join("server.mjs").is_file() {
                return Some(ancestor.to_path_buf());
            }
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        for ancestor in cwd.ancestors() {
            if ancestor.join("src").join("server.mjs").is_file() {
                return Some(ancestor.to_path_buf());
            }
        }
    }
    None
}

fn find_node_binary() -> String {
    if let Ok(node) = std::env::var("AXIOM_NODE") {
        if !node.trim().is_empty() {
            return node;
        }
    }
    #[cfg(windows)]
    {
        let default_win = Path::new(r"C:\Program Files\nodejs\node.exe");
        if default_win.is_file() {
            return default_win.to_string_lossy().into_owned();
        }
    }
    "node".to_string()
}

pub fn stop_node_backend_for_root(app_root: &Path) {
    #[cfg(windows)]
    {
        let server_mjs = app_root.join("src").join("server.mjs");
        if !server_mjs.is_file() {
            return;
        }
        let target = server_mjs.to_string_lossy().replace('/', "\\");
        let ps_script = "$target = $env:AXIOM_STOP_SERVER; if (-not $target) { exit 2 }; $procs = Get-CimInstance Win32_Process -Filter \"Name = 'node.exe'\" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and $_.CommandLine.Replace('/', '\\').IndexOf($target, [StringComparison]::OrdinalIgnoreCase) -ge 0 }; foreach ($p in $procs) { Stop-Process -Id $p.ProcessId -ErrorAction SilentlyContinue; $pr = Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue; if ($pr) { $null = $pr.WaitForExit(5000) } }";
        let run_shell = |exe: &str| {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            Command::new(exe)
                .args([
                    "-NoProfile",
                    "-NonInteractive",
                    "-WindowStyle",
                    "Hidden",
                    "-Command",
                    ps_script,
                ])
                .env("AXIOM_STOP_SERVER", &target)
                .creation_flags(CREATE_NO_WINDOW)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
        };
        if let Err(err) = run_shell("pwsh") {
            if err.kind() == std::io::ErrorKind::NotFound {
                let _ = run_shell("powershell");
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = app_root;
    }
}

pub fn stop_current_dir_node_backend() {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            stop_node_backend_for_root(dir);
        }
    }
}

#[derive(Debug)]
struct BackendState {
    mode: String,
    last_error: Option<String>,
    child: Option<Child>,
    backend_version: Option<String>,
    version_mismatch: bool,
}

pub struct BackendManager {
    pub config_path: PathBuf,
    pub config_id: String,
    pub vault_path: PathBuf,
    pub vault_name: String,
    pub backup_dir: PathBuf,
    pub port: u16,
    health_client: reqwest::blocking::Client,
    backup_client: reqwest::blocking::Client,
    state: Mutex<BackendState>,
}

impl BackendManager {
    pub fn new(config_path: PathBuf) -> Result<Self, String> {
        let config_id = compute_config_id(&config_path);
        let parsed = parse_axiom_config(&config_path)?;
        let vault_path = PathBuf::from(&parsed.vault);
        let vault_name = vault_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("Axiom")
            .to_string();
        let backup_dir = PathBuf::from(&parsed.backup_dir);
        let health_client = reqwest::blocking::Client::builder()
            .timeout(Duration::from_millis(1500))
            .no_proxy()
            .build()
            .map_err(|e| format!("Failed to create health HTTP client: {e}"))?;
        let backup_client = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(60))
            .no_proxy()
            .build()
            .map_err(|e| format!("Failed to create backup HTTP client: {e}"))?;
        Ok(Self {
            config_path,
            config_id,
            vault_path,
            vault_name,
            backup_dir,
            port: parsed.port,
            health_client,
            backup_client,
            state: Mutex::new(BackendState {
                mode: "uninitialized".to_string(),
                last_error: None,
                child: None,
                backend_version: None,
                version_mismatch: false,
            }),
        })
    }

    pub fn base_url(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    fn probe_health(&self) -> Result<Option<HealthResponse>, String> {
        let url = format!("{}/health", self.base_url());
        match self.health_client.get(&url).send() {
            Ok(resp) => {
                if !resp.status().is_success() {
                    return Ok(None);
                }
                let data = resp
                    .json::<HealthResponse>()
                    .map_err(|e| format!("Invalid /health payload: {e}"))?;
                Ok(Some(data))
            }
            Err(_) => Ok(None),
        }
    }

    fn restart_attached_via_script(&self, takeover: bool) -> Result<(), String> {
        let Some(app_root) = find_app_root() else {
            return Err("Could not find Axiom checkout (scripts/start.ps1).".to_string());
        };
        let start_script = app_root.join("scripts").join("start.ps1");
        if !start_script.is_file() {
            return Err(format!(
                "Missing Axiom start script at {}.",
                start_script.display()
            ));
        }

        let run_shell = |exe: &str| {
            let mut cmd = Command::new(exe);
            cmd.arg("-NoProfile")
                .arg("-NonInteractive")
                .arg("-WindowStyle")
                .arg("Hidden")
                .arg("-File")
                .arg(&start_script)
                .arg("-Restart");
            if takeover {
                cmd.arg("-TakeOver");
            }
            cmd.arg("-ConfigPath")
                .arg(&self.config_path)
                .current_dir(&app_root)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                const CREATE_NO_WINDOW: u32 = 0x0800_0000;
                cmd.creation_flags(CREATE_NO_WINDOW);
            }
            cmd.output()
        };

        let output = match run_shell("pwsh") {
            Ok(out) => out,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => run_shell("powershell")
                .map_err(|e| format!("Failed to invoke powershell restart script: {e}"))?,
            Err(err) => return Err(format!("Failed to invoke pwsh restart script: {err}")),
        };

        if output.status.success() {
            return Ok(());
        }
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let detail = if !stderr.is_empty() { stderr } else { stdout };
        Err(if detail.is_empty() {
            format!("start.ps1 -Restart exited with {}", output.status)
        } else {
            format!("start.ps1 -Restart failed: {detail}")
        })
    }

    pub fn sync_copilot_integration(&self) -> Result<(), String> {
        let Some(app_root) = find_app_root() else {
            return Err(
                "Could not find Axiom installation for Copilot integration sync.".to_string(),
            );
        };
        let script = app_root.join("scripts").join("sync-copilot.mjs");
        if !script.is_file() {
            return Err(format!(
                "Copilot integration sync script is missing from {}.",
                script.display()
            ));
        }
        let mut cmd = Command::new(find_node_binary());
        cmd.arg(&script)
            .current_dir(&app_root)
            .env("AXIOM_CONFIG", &self.config_path)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let output = cmd
            .output()
            .map_err(|error| format!("Failed to synchronize the Copilot integration: {error}"))?;
        if output.status.success() {
            return Ok(());
        }
        let stderr = String::from_utf8_lossy(&output.stderr);
        let stdout = String::from_utf8_lossy(&output.stdout);
        let detail = if stderr.trim().is_empty() {
            stdout.trim()
        } else {
            stderr.trim()
        };
        Err(if detail.is_empty() {
            format!("Copilot integration sync exited with {}", output.status)
        } else {
            format!("Copilot integration sync failed: {detail}")
        })
    }

    pub fn ensure_running(&self) -> BackendStatus {
        if let Ok(Some(health)) = self.probe_health() {
            if health.ok {
                if let Some(ref found_id) = health.config_id {
                    if found_id != &self.config_id {
                        let msg = format!(
                            "Port {} is already served by another Axiom config ({found_id} != {}).",
                            self.port, self.config_id
                        );
                        if let Ok(mut s) = self.state.lock() {
                            s.mode = "error".to_string();
                            s.last_error = Some(msg);
                            s.backend_version = health.app_version.clone();
                            s.version_mismatch = false;
                        }
                        return self.status_snapshot(Some(health));
                    }
                }

                let has_child = self
                    .state
                    .lock()
                    .map(|s| s.child.is_some())
                    .unwrap_or(false);
                let needs_api_upgrade =
                    health.api_version.unwrap_or(0) < REQUIRED_BACKEND_API_VERSION;
                let needs_version_restart =
                    health.app_version.as_deref() != Some(env!("CARGO_PKG_VERSION"));

                if !has_child && (needs_api_upgrade || needs_version_restart) {
                    let old_ver = health.api_version.unwrap_or(0);
                    let restart_result = self
                        .restart_attached_via_script(false)
                        .or_else(|owned_error| {
                            self.restart_attached_via_script(true)
                                .map_err(|takeover_error| {
                                    format!(
                                        "Owned restart failed: {owned_error}; takeover failed: {takeover_error}"
                                    )
                                })
                        });
                    if let Err(err) = restart_result {
                        if let Ok(mut s) = self.state.lock() {
                            s.backend_version = health.app_version.clone();
                            if !needs_api_upgrade {
                                s.mode = "attached".to_string();
                                s.version_mismatch = true;
                                s.last_error = Some(err);
                            } else {
                                s.mode = "error".to_string();
                                s.version_mismatch = false;
                                s.last_error = Some(format!(
                                    "Attached Axiom backend is outdated (apiVersion {old_ver} < {REQUIRED_BACKEND_API_VERSION}) and auto-restart failed: {err}"
                                ));
                            }
                        }
                        return self.status_snapshot(Some(health));
                    }

                    let deadline = Instant::now() + Duration::from_secs(5);
                    while Instant::now() < deadline {
                        if let Ok(Some(refreshed)) = self.probe_health() {
                            if refreshed.ok
                                && refreshed.api_version.unwrap_or(0)
                                    >= REQUIRED_BACKEND_API_VERSION
                                && (!needs_version_restart
                                    || refreshed.app_version.as_deref()
                                        == Some(env!("CARGO_PKG_VERSION")))
                            {
                                if let Ok(mut s) = self.state.lock() {
                                    s.mode = "attached".to_string();
                                    s.backend_version = refreshed.app_version.clone();
                                    s.version_mismatch = false;
                                    s.last_error = None;
                                }
                                return self.status_snapshot(Some(refreshed));
                            }
                        }
                        std::thread::sleep(Duration::from_millis(200));
                    }

                    if let Ok(Some(still_old)) = self.probe_health() {
                        if still_old.ok {
                            if let Ok(mut s) = self.state.lock() {
                                s.backend_version = still_old.app_version.clone();
                                if still_old.api_version.unwrap_or(0)
                                    < REQUIRED_BACKEND_API_VERSION
                                {
                                    s.mode = "error".to_string();
                                    s.version_mismatch = false;
                                    s.last_error = Some(format!(
                                        "Attached Axiom backend remained outdated after restart (apiVersion {} < {REQUIRED_BACKEND_API_VERSION}).",
                                        still_old.api_version.unwrap_or(0)
                                    ));
                                } else {
                                    s.mode = "attached".to_string();
                                    s.version_mismatch = still_old.app_version.as_deref()
                                        != Some(env!("CARGO_PKG_VERSION"));
                                    s.last_error = None;
                                }
                            }
                            return self.status_snapshot(Some(still_old));
                        }
                    }
                } else {
                    if let Ok(mut s) = self.state.lock() {
                        s.mode = if has_child {
                            "spawned".to_string()
                        } else {
                            "attached".to_string()
                        };
                        s.backend_version = health.app_version.clone();
                        s.version_mismatch = needs_version_restart && !has_child;
                        s.last_error = None;
                    }
                    return self.status_snapshot(Some(health));
                }
            }
        }

        let Some(app_root) = find_app_root() else {
            if let Ok(mut s) = self.state.lock() {
                s.mode = "error".to_string();
                s.version_mismatch = false;
                s.last_error =
                    Some("Could not find Axiom backend (src/server.mjs).".to_string());
            }
            return self.status_snapshot(None);
        };
        let server_script = app_root.join("src").join("server.mjs");
        let node = find_node_binary();
        let mut cmd = Command::new(&node);
        cmd.arg(&server_script)
            .arg(&self.config_path)
            .current_dir(&app_root)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        match cmd.spawn() {
            Ok(child) => {
                if let Ok(mut s) = self.state.lock() {
                    s.child = Some(child);
                    s.mode = "spawned".to_string();
                    s.version_mismatch = false;
                }
            }
            Err(e) => {
                if let Ok(mut s) = self.state.lock() {
                    s.mode = "error".to_string();
                    s.version_mismatch = false;
                    s.last_error = Some(format!("Failed to launch Node backend ({node}): {e}"));
                }
                return self.status_snapshot(None);
            }
        }

        let deadline = Instant::now() + Duration::from_secs(15);
        while Instant::now() < deadline {
            if let Ok(Some(health)) = self.probe_health() {
                if health.ok {
                    if let Ok(mut s) = self.state.lock() {
                        s.last_error = None;
                        s.backend_version = health.app_version.clone();
                        s.version_mismatch = false;
                    }
                    return self.status_snapshot(Some(health));
                }
            }

            let exited = self
                .state
                .lock()
                .ok()
                .and_then(|mut s| match s.child.as_mut()?.try_wait() {
                    Ok(Some(status)) => {
                        s.child = None;
                        Some(status)
                    }
                    _ => None,
                });

            if let Some(exit) = exited {
                if let Ok(Some(health)) = self.probe_health() {
                    if health.ok && health.config_id.as_deref() == Some(&self.config_id) {
                        if let Ok(mut s) = self.state.lock() {
                            s.mode = "attached".to_string();
                            s.last_error = None;
                            s.backend_version = health.app_version.clone();
                            s.version_mismatch =
                                health.app_version.as_deref() != Some(env!("CARGO_PKG_VERSION"));
                        }
                        return self.status_snapshot(Some(health));
                    }
                }
                if let Ok(mut s) = self.state.lock() {
                    s.mode = "error".to_string();
                    s.last_error = Some(format!(
                        "Axiom backend exited early ({exit}). Inspect .state/runtime-{}/server.log.",
                        self.config_id
                    ));
                }
                return self.status_snapshot(None);
            }
            std::thread::sleep(Duration::from_millis(200));
        }

        if let Ok(mut s) = self.state.lock() {
            s.mode = "error".to_string();
            s.last_error = Some(format!(
                "Timed out waiting for Axiom backend on 127.0.0.1:{}.",
                self.port
            ));
        }
        self.status_snapshot(None)
    }

    pub fn current_status(&self) -> BackendStatus {
        let has_child = if let Ok(mut s) = self.state.lock() {
            if let Some(ref mut child) = s.child {
                if let Ok(Some(_)) = child.try_wait() {
                    s.child = None;
                }
            }
            s.child.is_some()
        } else {
            false
        };

        match self.probe_health() {
            Ok(Some(health)) if health.ok => {
                if let Ok(mut s) = self.state.lock() {
                    if !has_child && s.mode != "attached" {
                        s.mode = "attached".to_string();
                    }
                    s.backend_version = health.app_version.clone();
                    let mismatch =
                        !has_child && health.app_version.as_deref() != Some(env!("CARGO_PKG_VERSION"));
                    s.version_mismatch = mismatch;
                    if !mismatch {
                        s.last_error = None;
                    }
                }
                self.status_snapshot(Some(health))
            }
            _ => self.status_snapshot(None),
        }
    }

    pub fn restart(&self, takeover: bool) -> BackendStatus {
        let taken_child = self.state.lock().ok().and_then(|mut s| s.child.take());
        if let Some(mut child) = taken_child {
            let _ = child.kill();
            let _ = child.wait();
        } else if let Err(err) = self.restart_attached_via_script(takeover) {
            let snapshot_health = self.probe_health().ok().flatten();
            if let Ok(mut s) = self.state.lock() {
                s.mode = "error".to_string();
                s.last_error = Some(err);
            }
            return self.status_snapshot(snapshot_health);
        }
        self.ensure_running()
    }

    pub fn trigger_backup(&self) -> Result<String, String> {
        let base = self.base_url();
        let session_resp = self
            .health_client
            .get(format!("{base}/api/editor-session"))
            .send()
            .map_err(|e| format!("Failed to fetch editor session: {e}"))?;
        let session: serde_json::Value = session_resp
            .json()
            .map_err(|e| format!("Invalid session response: {e}"))?;
        let token = session
            .get("token")
            .and_then(|t| t.as_str())
            .ok_or_else(|| "Missing CSRF token.".to_string())?;
        let resp = self
            .backup_client
            .post(format!("{base}/api/recovery/backup"))
            .header("Origin", &base)
            .header("Content-Type", "application/json")
            .header("X-Shared-Brain-CSRF", token)
            .body("{}")
            .send()
            .map_err(|e| format!("Backup request failed: {e}"))?;
        let status = resp.status();
        let body = resp.text().unwrap_or_default();
        if !status.is_success() {
            return Err(format!("Backup failed ({status}): {body}"));
        }
        Ok(body)
    }

    pub fn shutdown_if_spawned(&self) {
        let taken_child = self.state.lock().ok().and_then(|mut s| s.child.take());
        if let Some(mut child) = taken_child {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    pub fn shutdown_owned_or_app_root_backend(&self) {
        self.shutdown_if_spawned();
        if let Some(app_root) = find_app_root() {
            stop_node_backend_for_root(&app_root);
        }
    }

    fn status_snapshot(&self, health: Option<HealthResponse>) -> BackendStatus {
        let (mode, last_error, backend_version, version_mismatch) = self
            .state
            .lock()
            .map(|s| {
                (
                    s.mode.clone(),
                    s.last_error.clone(),
                    s.backend_version.clone(),
                    s.version_mismatch,
                )
            })
            .unwrap_or_else(|_| ("error".to_string(), None, None, false));
        let app_version = health
            .as_ref()
            .and_then(|h| h.app_version.clone())
            .or(backend_version);
        BackendStatus {
            mode,
            healthy: health.as_ref().is_some_and(|h| h.ok),
            port: self.port,
            base_url: self.base_url(),
            config_path: self.config_path.to_string_lossy().into_owned(),
            config_id: self.config_id.clone(),
            vault_path: self.vault_path.to_string_lossy().into_owned(),
            vault_name: self.vault_name.clone(),
            backup_dir: self.backup_dir.to_string_lossy().into_owned(),
            pid: health.as_ref().and_then(|h| h.pid),
            uptime_seconds: health.as_ref().and_then(|h| h.uptime_seconds),
            app_version,
            version_mismatch,
            error: last_error,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_id_matches_node_sha256_contract() {
        let p = Path::new(r"\\?\C:\Private\Axiom\config.json");
        let stripped = strip_verbatim_prefix(p);
        assert_eq!(stripped.to_string_lossy(), r"C:\Private\Axiom\config.json");

        let id = compute_config_id(&stripped);
        let mut h = Sha256::new();
        h.update(b"c:\\private\\axiom\\config.json");
        let expected = hex::encode(h.finalize())[..16].to_ascii_uppercase();
        assert_eq!(id, expected);
    }

    #[test]
    fn backend_stop_target_is_not_passed_as_a_script_argument() {
        let source = include_str!("backend.rs");
        let marker = "let ps_script =";
        let start = source.find(marker).expect("stop script marker");
        let end = source[start..]
            .find("if let Err(err)")
            .expect("shell invocation");
        let section = &source[start..start + end];
        assert!(section.contains("AXIOM_STOP_SERVER"));
        assert!(section.contains(".env(\"AXIOM_STOP_SERVER\", &target)"));
        assert!(!section.contains("&target])"));
    }

    #[test]
    fn parses_axiom_config_file() {
        let dir = std::env::temp_dir().join(format!("axiom-backend-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let cfg = dir.join("config.json");
        fs::write(
            &cfg,
            r#"{"vault":"C:/tmp/vault","backupDir":"C:/tmp/backup","port":4399,"projects":[]}"#,
        )
        .unwrap();
        let parsed = parse_axiom_config(&cfg).unwrap();
        assert_eq!(parsed.port, 4399);
        assert_eq!(parsed.vault, "C:/tmp/vault");
        assert_eq!(parsed.backup_dir, "C:/tmp/backup");
        let _ = fs::remove_dir_all(&dir);
    }
}
