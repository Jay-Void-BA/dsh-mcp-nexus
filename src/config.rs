use std::ffi::OsString;
use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use clap::Parser;
use serde::{Deserialize, Serialize};
use serde_yaml::{Mapping, Value};
use uuid::Uuid;

pub const DEFAULT_PORT: u16 = 3081;
pub const DEFAULT_MAX_CONCURRENCY: usize = 8;
pub const MIN_CONCURRENCY: usize = 1;
pub const MAX_CONCURRENCY_LIMIT: usize = 32;
pub const DEFAULT_TIMEOUT_MS: u64 = 2_400_000;
pub const MAX_TIMEOUT_MS: u64 = 3_600_000;
pub const HARD_MAX_TIMEOUT_MS: u64 = 7_200_000;
pub const MIN_TIMEOUT_MS: u64 = 1_000;
pub const DEFAULT_SSE_KEEPALIVE_SECS: u64 = 15;
pub const GRACEFUL_SIGTERM_WAIT_MS: u64 = 5_500;

pub const DEFAULT_SPAWN_JITTER_MS: u64 = 100;
pub const DEFAULT_IDLE_TTL_SECS: u64 = 600;
pub const DEFAULT_MAX_LIVE_WORKERS: usize = 16;
pub const DEFAULT_UPSTREAM_URL: &str = "http://127.0.0.1:8787/v1";
pub const DEFAULT_DSH_BIN: &str = "dsh";
pub const DEFAULT_SQLITE_MAX_MB: u64 = 256;
pub const DEFAULT_SQLITE_RETENTION_DAYS: u64 = 14;
pub const APPROVAL_MODE_ASK: &str = "ask";
pub const APPROVAL_MODE_REJECT: &str = "reject";

#[derive(Debug, Clone, Parser)]
#[command(
    name = "dsh-mcp-nexus",
    version,
    about = "Loopback gateway supervising DSH ACP workers for DSH MCP Nexus"
)]
pub struct CliArgs {
    #[arg(long, env = "DSH_NEXUS_HOST", default_value = "127.0.0.1")]
    pub host: String,

    #[arg(long, env = "DSH_NEXUS_PORT", default_value_t = DEFAULT_PORT)]
    pub port: u16,

    #[arg(
        long,
        env = "DSH_MAX_CONCURRENCY",
        default_value_t = DEFAULT_MAX_CONCURRENCY
    )]
    pub max_concurrency: usize,

    #[arg(
        long,
        env = "DSH_DEFAULT_TIMEOUT_MS",
        default_value_t = DEFAULT_TIMEOUT_MS
    )]
    pub default_timeout_ms: u64,

    #[arg(long, env = "DSH_MAX_TIMEOUT_MS", default_value_t = MAX_TIMEOUT_MS)]
    pub max_timeout_ms: u64,

    #[arg(long, env = "DSH_SPAWN_JITTER_MS", default_value_t = DEFAULT_SPAWN_JITTER_MS)]
    pub spawn_jitter_ms: u64,

    #[arg(long, env = "DSH_IDLE_TTL_SECS", default_value_t = DEFAULT_IDLE_TTL_SECS)]
    pub idle_ttl_secs: u64,

    #[arg(
        long,
        env = "DSH_MAX_LIVE_WORKERS",
        default_value_t = DEFAULT_MAX_LIVE_WORKERS
    )]
    pub max_live_workers: usize,

    #[arg(long, env = "DSH_NEXUS_DB")]
    pub db_path: Option<PathBuf>,

    #[arg(long, env = "DSH_UPSTREAM_URL", default_value = DEFAULT_UPSTREAM_URL)]
    pub upstream_url: String,

    #[arg(long, env = "DSH_BIN", default_value = DEFAULT_DSH_BIN)]
    pub dsh_bin: String,

    #[arg(long, default_value_t = DEFAULT_SQLITE_MAX_MB)]
    pub sqlite_max_mb: u64,

    #[arg(long, default_value_t = DEFAULT_SQLITE_RETENTION_DAYS)]
    pub sqlite_retention_days: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ApprovalPolicy {
    pub default_mode: String,
    pub auto_allow_read_only: bool,
    pub allow_tools: Vec<String>,
    pub deny_patterns: Vec<String>,
}

impl Default for ApprovalPolicy {
    fn default() -> Self {
        Self {
            default_mode: APPROVAL_MODE_ASK.to_string(),
            auto_allow_read_only: true,
            allow_tools: Vec::new(),
            deny_patterns: Vec::new(),
        }
    }
}

impl ApprovalPolicy {
    pub fn is_valid_mode(mode: &str) -> bool {
        matches!(mode, APPROVAL_MODE_ASK | APPROVAL_MODE_REJECT)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RuntimeConfig {
    pub max_concurrency: usize,
    pub default_timeout_ms: u64,
    pub max_timeout_ms: u64,
    pub spawn_jitter_ms: u64,
    pub idle_ttl_secs: u64,
    pub max_live_workers: usize,
    pub upstream_url: String,
    pub dsh_bin: String,
    pub sqlite_max_mb: u64,
    pub sqlite_retention_days: u64,
    pub approval_policy: ApprovalPolicy,
    pub default_provider: String,
    pub default_model: String,
}

impl Default for RuntimeConfig {
    fn default() -> Self {
        Self {
            max_concurrency: DEFAULT_MAX_CONCURRENCY,
            default_timeout_ms: DEFAULT_TIMEOUT_MS,
            max_timeout_ms: MAX_TIMEOUT_MS,
            spawn_jitter_ms: DEFAULT_SPAWN_JITTER_MS,
            idle_ttl_secs: DEFAULT_IDLE_TTL_SECS,
            max_live_workers: DEFAULT_MAX_LIVE_WORKERS,
            upstream_url: DEFAULT_UPSTREAM_URL.to_string(),
            dsh_bin: DEFAULT_DSH_BIN.to_string(),
            sqlite_max_mb: DEFAULT_SQLITE_MAX_MB,
            sqlite_retention_days: DEFAULT_SQLITE_RETENTION_DAYS,
            approval_policy: ApprovalPolicy::default(),
            default_provider: String::new(),
            default_model: String::new(),
        }
    }
}

impl RuntimeConfig {
    pub fn from_cli(args: &CliArgs) -> Self {
        Self {
            max_concurrency: args.max_concurrency,
            default_timeout_ms: args.default_timeout_ms,
            max_timeout_ms: args.max_timeout_ms,
            spawn_jitter_ms: args.spawn_jitter_ms,
            idle_ttl_secs: args.idle_ttl_secs,
            max_live_workers: args.max_live_workers,
            upstream_url: args.upstream_url.clone(),
            dsh_bin: args.dsh_bin.clone(),
            sqlite_max_mb: args.sqlite_max_mb,
            sqlite_retention_days: args.sqlite_retention_days,
            approval_policy: ApprovalPolicy::default(),
            default_provider: String::new(),
            default_model: String::new(),
        }
    }

    pub fn validate(&self) -> Result<(), String> {
        if !(MIN_CONCURRENCY..=MAX_CONCURRENCY_LIMIT).contains(&self.max_concurrency) {
            return Err(format!(
                "max_concurrency must be within {MIN_CONCURRENCY}..={MAX_CONCURRENCY_LIMIT}"
            ));
        }
        if self.max_timeout_ms < MIN_TIMEOUT_MS || self.max_timeout_ms > HARD_MAX_TIMEOUT_MS {
            return Err(format!(
                "max_timeout_ms must be within {MIN_TIMEOUT_MS}..={HARD_MAX_TIMEOUT_MS}"
            ));
        }
        if self.default_timeout_ms == 0 || self.default_timeout_ms > self.max_timeout_ms {
            return Err(format!(
                "default_timeout_ms must be within 1..={}",
                self.max_timeout_ms
            ));
        }
        if self.max_live_workers == 0 {
            return Err("max_live_workers must be at least 1".to_string());
        }
        if !ApprovalPolicy::is_valid_mode(&self.approval_policy.default_mode) {
            return Err(format!(
                "approval_policy.default_mode must be '{APPROVAL_MODE_ASK}' or '{APPROVAL_MODE_REJECT}'"
            ));
        }
        Ok(())
    }

    pub fn normalized(mut self) -> Self {
        self.max_concurrency = self
            .max_concurrency
            .clamp(MIN_CONCURRENCY, MAX_CONCURRENCY_LIMIT);
        self.max_live_workers = self.max_live_workers.max(self.max_concurrency);
        self.max_timeout_ms = self
            .max_timeout_ms
            .clamp(MIN_TIMEOUT_MS, HARD_MAX_TIMEOUT_MS);
        if self.default_timeout_ms == 0 || self.default_timeout_ms > self.max_timeout_ms {
            self.default_timeout_ms = self.max_timeout_ms;
        }
        self.idle_ttl_secs = self.idle_ttl_secs.max(1);
        self.sqlite_max_mb = self.sqlite_max_mb.max(1);
        self.sqlite_retention_days = self.sqlite_retention_days.max(1);
        self
    }
}

const SENSITIVE_KEY_FRAGMENTS: &[&str] = &[
    "key",
    "token",
    "secret",
    "password",
    "auth",
    "credential",
    "cookie",
    "private",
];

fn is_sensitive_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    SENSITIVE_KEY_FRAGMENTS
        .iter()
        .any(|fragment| lower.contains(*fragment))
}

fn clean_name(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return None;
    }
    if trimmed.chars().any(char::is_control) {
        return None;
    }
    Some(trimmed.to_string())
}

fn mapping_string_field(map: &Mapping, field: &str) -> Option<String> {
    for (key, value) in map {
        let (Some(key_name), Some(value_text)) = (key.as_str(), value.as_str()) else {
            continue;
        };
        if key_name.eq_ignore_ascii_case(field) {
            return clean_name(value_text);
        }
    }
    None
}

fn redact_value(value: &Value) -> Value {
    match value {
        Value::Mapping(map) => {
            let mut redacted = Mapping::new();
            for (key, child) in map {
                if let Some(name) = key.as_str() {
                    if is_sensitive_key(name) {
                        continue;
                    }
                }
                let _ = redacted.insert(key.clone(), redact_value(child));
            }
            Value::Mapping(redacted)
        }
        Value::Sequence(seq) => {
            let items: Vec<Value> = seq.iter().map(redact_value).collect();
            Value::Sequence(items)
        }
        Value::Tagged(tagged) => redact_value(&tagged.value),
        other => other.clone(),
    }
}

fn collect_defaults(value: &Value, provider: &mut Option<String>, model: &mut Option<String>) {
    match value {
        Value::Mapping(map) => {
            for (key, child) in map {
                let Some(key_name) = key.as_str() else {
                    collect_defaults(child, provider, model);
                    continue;
                };
                if is_sensitive_key(key_name) {
                    continue;
                }
                let compact: String = key_name
                    .chars()
                    .filter(|c| c.is_ascii_alphanumeric())
                    .map(|c| c.to_ascii_lowercase())
                    .collect();
                match compact.as_str() {
                    "defaultprovider" | "primaryprovider" => {
                        if provider.is_none() {
                            *provider = child.as_str().and_then(clean_name);
                        }
                    }
                    "defaultmodel" | "primarymodel" => {
                        if model.is_none() {
                            *model = child.as_str().and_then(clean_name);
                        }
                    }
                    "provider" | "providers" => {
                        if provider.is_none() {
                            if let Some(inner) = child.as_mapping() {
                                *provider = mapping_string_field(inner, "default");
                            }
                        }
                    }
                    "model" | "models" => {
                        if let Some(inner) = child.as_mapping() {
                            if model.is_none() {
                                *model = mapping_string_field(inner, "default")
                                    .or_else(|| mapping_string_field(inner, "model"));
                            }
                            if provider.is_none() {
                                *provider = mapping_string_field(inner, "provider");
                            }
                        }
                    }
                    "default" | "defaults" | "llm" | "defaultllm" => {
                        if let Some(inner) = child.as_mapping() {
                            if provider.is_none() {
                                *provider = mapping_string_field(inner, "provider");
                            }
                            if model.is_none() {
                                *model = mapping_string_field(inner, "model");
                            }
                        }
                    }
                    _ => {}
                }
                collect_defaults(child, provider, model);
            }
        }
        Value::Sequence(seq) => {
            for item in seq {
                collect_defaults(item, provider, model);
            }
        }
        _ => {}
    }
}

pub fn atomic_write_file(path: &Path, content: &[u8]) -> io::Result<()> {
    let parent = match path.parent() {
        Some(dir) if !dir.as_os_str().is_empty() => dir,
        _ => Path::new("."),
    };
    let file_name = path.file_name().ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "atomic_write_file target has no file name",
        )
    })?;
    let mut tmp_name = OsString::from(".");
    tmp_name.push(file_name);
    tmp_name.push(format!(".tmp-{}", Uuid::new_v4()));
    let tmp_path = parent.join(tmp_name);

    let result = write_tmp_and_rename(&tmp_path, path, content);
    if result.is_err() {
        let _ = fs::remove_file(&tmp_path);
        return result;
    }
    if let Ok(dir) = File::open(parent) {
        let _ = dir.sync_all();
    }
    result
}

fn write_tmp_and_rename(tmp_path: &Path, target: &Path, content: &[u8]) -> io::Result<()> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(tmp_path)?;
    file.write_all(content)?;
    file.sync_all()?;
    drop(file);
    fs::rename(tmp_path, target)
}

pub fn default_cordis_patch_path() -> Option<PathBuf> {
    let home = std::env::var_os("HOME")?;
    if home.is_empty() {
        return None;
    }
    Some(
        PathBuf::from(home)
            .join(".dsh")
            .join("profiles")
            .join("web")
            .join("cordis.patch.yml"),
    )
}

pub struct PatchOverlayGuard {
    overlay_path: Option<PathBuf>,
    default_provider: Option<String>,
    default_model: Option<String>,
}

impl fmt::Debug for PatchOverlayGuard {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PatchOverlayGuard")
            .field("overlay_loaded", &self.overlay_path.is_some())
            .field("has_default_provider", &self.default_provider.is_some())
            .field("has_default_model", &self.default_model.is_some())
            .finish()
    }
}

impl Default for PatchOverlayGuard {
    fn default() -> Self {
        Self::new(None)
    }
}

impl Drop for PatchOverlayGuard {
    fn drop(&mut self) {
        if let Some(path) = self.overlay_path.take() {
            if let Err(err) = fs::remove_file(&path) {
                if err.kind() != io::ErrorKind::NotFound {
                    tracing::warn!(
                        path = %path.display(),
                        error = %err,
                        "failed to remove temporary cordis overlay file"
                    );
                }
            }
        }
    }
}

impl PatchOverlayGuard {
    /// None checks the default user profile patch; Some(path) overrides the source path.
    pub fn new(cordis_patch_path: Option<PathBuf>) -> Self {
        let source = cordis_patch_path.or_else(default_cordis_patch_path);
        match source {
            Some(path) => Self::from_path(&path),
            None => Self::disabled(),
        }
    }

    /// Explicit loader: Some(path) loads that path, None disables the overlay entirely.
    pub fn load(cordis_patch_path: Option<PathBuf>) -> Self {
        match cordis_patch_path {
            Some(path) => Self::from_path(&path),
            None => Self::disabled(),
        }
    }

    pub fn from_default_profile() -> Self {
        Self::new(None)
    }

    pub fn disabled() -> Self {
        Self {
            overlay_path: None,
            default_provider: None,
            default_model: None,
        }
    }

    pub fn from_path(path: &Path) -> Self {
        let raw = match fs::read_to_string(path) {
            Ok(raw) => raw,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Self::disabled(),
            Err(err) => {
                tracing::warn!(
                    path = %path.display(),
                    error = %err,
                    "unable to read cordis patch; continuing without overlay"
                );
                return Self::disabled();
            }
        };
        let parsed: Value = match serde_yaml::from_str(&raw) {
            Ok(value) => value,
            Err(_) => {
                tracing::warn!(
                    path = %path.display(),
                    "cordis patch is not valid YAML; continuing without overlay"
                );
                return Self::disabled();
            }
        };
        let redacted = redact_value(&parsed);
        let mut provider = None;
        let mut model = None;
        collect_defaults(&redacted, &mut provider, &mut model);
        if provider.is_none() && model.is_none() {
            return Self::disabled();
        }

        let mut overlay = Mapping::new();
        if let Some(name) = &provider {
            let _ = overlay.insert(
                Value::String("default_provider".to_string()),
                Value::String(name.clone()),
            );
        }
        if let Some(name) = &model {
            let _ = overlay.insert(
                Value::String("default_model".to_string()),
                Value::String(name.clone()),
            );
        }
        let content = match serde_yaml::to_string(&overlay) {
            Ok(content) => content,
            Err(_) => {
                tracing::warn!(
                    path = %path.display(),
                    "unable to serialize sanitized cordis overlay"
                );
                return Self::disabled();
            }
        };

        let overlay_dir = match path.parent() {
            Some(dir) if !dir.as_os_str().is_empty() => dir.to_path_buf(),
            _ => PathBuf::from("."),
        };
        let absolute_dir = fs::canonicalize(&overlay_dir).unwrap_or(overlay_dir);
        let overlay_path = absolute_dir.join(format!(".dsh-nexus-overlay-{}.yml", Uuid::new_v4()));
        if let Err(err) = atomic_write_file(&overlay_path, content.as_bytes()) {
            tracing::warn!(
                path = %overlay_path.display(),
                error = %err,
                "failed to write sanitized cordis overlay"
            );
            return Self::disabled();
        }
        tracing::info!(
            path = %overlay_path.display(),
            has_default_provider = provider.is_some(),
            has_default_model = model.is_some(),
            "sanitized cordis overlay prepared"
        );
        Self {
            overlay_path: Some(overlay_path),
            default_provider: provider,
            default_model: model,
        }
    }

    pub fn overlay_path(&self) -> Option<&Path> {
        self.overlay_path.as_deref()
    }

    pub fn default_provider(&self) -> Option<&str> {
        self.default_provider.as_deref()
    }

    pub fn default_model(&self) -> Option<&str> {
        self.default_model.as_deref()
    }

    pub fn apply_to(&self, config: &mut RuntimeConfig) {
        if let Some(provider) = &self.default_provider {
            config.default_provider = provider.clone();
        }
        if let Some(model) = &self.default_model {
            config.default_model = model.clone();
        }
    }
}
