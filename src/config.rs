use std::ffi::OsString;
use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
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
pub const DEFAULT_MAX_CONTINUATION_ROUNDS: u32 = 2;
pub const MAX_CONTINUATION_ROUNDS_LIMIT: u32 = 5;
pub const DEFAULT_RESPONSE_IDLE_TIMEOUT_MS: u64 = 600_000;
pub const DEFAULT_RECENT_SESSION_LIMIT: usize = 200;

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

    #[arg(
        long,
        env = "DSH_NEXUS_MAX_CONTINUATION_ROUNDS",
        default_value_t = DEFAULT_MAX_CONTINUATION_ROUNDS
    )]
    pub max_continuation_rounds: u32,

    #[arg(
        long,
        env = "DSH_NEXUS_RESPONSE_IDLE_TIMEOUT_MS",
        default_value_t = DEFAULT_RESPONSE_IDLE_TIMEOUT_MS
    )]
    pub response_idle_timeout_ms: u64,

    #[arg(long, env = "DSH_NEXUS_DB")]
    pub db_path: Option<PathBuf>,

    #[arg(long, env = "DSH_NEXUS_PATCH_FILE")]
    pub patch_file: Option<PathBuf>,

    #[arg(long, env = "DSH_UPSTREAM_URL", default_value = DEFAULT_UPSTREAM_URL)]
    pub upstream_url: String,

    #[arg(long, env = "DSH_NEXUS_TOKEN")]
    pub token: Option<String>,

    #[arg(long, env = "DSH_NEXUS_EXPORTS_FILE")]
    pub exports_path: Option<PathBuf>,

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
    #[serde(default = "default_max_continuation_rounds")]
    pub max_continuation_rounds: u32,
    #[serde(default = "default_response_idle_timeout_ms")]
    pub response_idle_timeout_ms: u64,
    pub upstream_url: String,
    pub dsh_bin: String,
    pub sqlite_max_mb: u64,
    pub sqlite_retention_days: u64,
    pub approval_policy: ApprovalPolicy,
    pub default_provider: String,
    pub default_model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exports_path: Option<PathBuf>,
    #[serde(default, skip_serializing)]
    pub auth_token: Option<String>,
}

/// Default persistent export registry used by the `dsh-mcp-expose` compatible
/// single-session endpoints.
pub fn default_exports_path() -> PathBuf {
    let home = std::env::var_os("HOME")
        .filter(|home| !home.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    home.join(".dsh").join("mcp-expose").join("exports.json")
}

fn default_max_continuation_rounds() -> u32 {
    DEFAULT_MAX_CONTINUATION_ROUNDS
}

fn default_response_idle_timeout_ms() -> u64 {
    DEFAULT_RESPONSE_IDLE_TIMEOUT_MS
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
            max_continuation_rounds: DEFAULT_MAX_CONTINUATION_ROUNDS,
            response_idle_timeout_ms: DEFAULT_RESPONSE_IDLE_TIMEOUT_MS,
            upstream_url: DEFAULT_UPSTREAM_URL.to_string(),
            dsh_bin: DEFAULT_DSH_BIN.to_string(),
            sqlite_max_mb: DEFAULT_SQLITE_MAX_MB,
            sqlite_retention_days: DEFAULT_SQLITE_RETENTION_DAYS,
            approval_policy: ApprovalPolicy::default(),
            default_provider: String::new(),
            default_model: String::new(),
            exports_path: None,
            auth_token: None,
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
            max_continuation_rounds: args.max_continuation_rounds,
            response_idle_timeout_ms: args.response_idle_timeout_ms,
            upstream_url: args.upstream_url.clone(),
            dsh_bin: args.dsh_bin.clone(),
            sqlite_max_mb: args.sqlite_max_mb,
            sqlite_retention_days: args.sqlite_retention_days,
            approval_policy: ApprovalPolicy::default(),
            default_provider: String::new(),
            default_model: String::new(),
            exports_path: args.exports_path.clone(),
            auth_token: args.token.clone(),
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
        self.max_continuation_rounds = self
            .max_continuation_rounds
            .min(MAX_CONTINUATION_ROUNDS_LIMIT);
        self.sqlite_max_mb = self.sqlite_max_mb.max(1);
        self.sqlite_retention_days = self.sqlite_retention_days.max(1);
        self.auth_token = self
            .auth_token
            .map(|token| token.trim().to_string())
            .filter(|token| !token.is_empty());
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

/// Cordis keeps provider credentials as environment-variable *names* in
/// apiKeyEnv / api_key_env. Those fields must survive redaction, or the ACP
/// overlay can no longer tell where a provider secret is meant to come from.
const ENV_REFERENCE_KEY: &str = "apikeyenv";

/// Entry of a Cordis top-level patch sequence that pins the default model.
const CORDIS_DEFAULT_MODEL_ENTRY: &str = "agent-default-model";

/// ACP profile plugin entry that pins its own provider/model route.
const CORDIS_ACP_ENTRY: &str = "acp";

fn normalize_key_name(key: &str) -> String {
    let mut normalized = String::with_capacity(key.len());
    for ch in key.chars() {
        if ch.is_ascii_alphanumeric() {
            normalized.push(ch.to_ascii_lowercase());
        }
    }
    normalized
}

fn is_env_reference_key(key: &str) -> bool {
    normalize_key_name(key) == ENV_REFERENCE_KEY
}

pub(crate) fn is_sensitive_key(key: &str) -> bool {
    if is_env_reference_key(key) {
        return false;
    }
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

fn mapping_child<'a>(map: &'a Mapping, field: &str) -> Option<&'a Value> {
    for (key, value) in map {
        let Some(key_name) = key.as_str() else {
            continue;
        };
        if key_name.eq_ignore_ascii_case(field) {
            return Some(value);
        }
    }
    None
}

fn mapping_child_mapping<'a>(map: &'a Mapping, field: &str) -> Option<&'a Mapping> {
    let value = mapping_child(map, field);
    value.and_then(Value::as_mapping)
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
                let compact = normalize_key_name(key_name);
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

fn is_acp_overlay_entry(map: &Mapping) -> bool {
    let id = mapping_string_field(map, "id").unwrap_or_default();
    let id_lower = id.to_ascii_lowercase();
    let name_lower = mapping_string_field(map, "name")
        .unwrap_or_default()
        .to_ascii_lowercase();
    let excluded = name_lower.contains("dsh-mcp-expose")
        || name_lower.contains("mcp-expose")
        || name_lower.contains("client-ui")
        || id_lower.starts_with("ui-")
        || id_lower.starts_with("web-");
    if excluded {
        return false;
    }
    id_lower == CORDIS_ACP_ENTRY
        || id_lower == CORDIS_DEFAULT_MODEL_ENTRY
        || id_lower == "llm"
        || id_lower.starts_with("llm-")
}

fn filter_acp_overlay_entries(entries: &[Value]) -> Vec<Value> {
    entries
        .iter()
        .filter(|entry| entry.as_mapping().is_some_and(is_acp_overlay_entry))
        .map(redact_value)
        .collect()
}

fn cordis_sequence_defaults(
    entries: &[Value],
    provider: &mut Option<String>,
    model: &mut Option<String>,
) {
    for entry in entries {
        let Some(map) = entry.as_mapping() else {
            continue;
        };
        let Some(id) = mapping_string_field(map, "id") else {
            continue;
        };
        if !id.eq_ignore_ascii_case(CORDIS_DEFAULT_MODEL_ENTRY) {
            continue;
        }
        let Some(config) = mapping_child_mapping(map, "config") else {
            continue;
        };
        if provider.is_none() {
            *provider = mapping_string_field(config, "provider");
        }
        if model.is_none() {
            *model = mapping_string_field(config, "model");
        }
    }
}

fn collect_sequence_defaults(
    entries: &[Value],
    provider: &mut Option<String>,
    model: &mut Option<String>,
) {
    for entry in entries {
        collect_defaults(entry, provider, model);
    }
}

fn insert_if_missing(map: &mut Mapping, field: &str, value: Option<&str>) {
    let Some(value) = value else {
        return;
    };
    if mapping_child(map, field).is_some() {
        return;
    }
    let _ = map.insert(
        Value::String(field.to_string()),
        Value::String(value.to_string()),
    );
}

fn acp_config(provider: Option<&str>, model: Option<&str>) -> Mapping {
    let mut config = Mapping::new();
    insert_if_missing(&mut config, "provider", provider);
    insert_if_missing(&mut config, "model", model);
    config
}

fn apply_acp_config_defaults(map: &mut Mapping, provider: Option<&str>, model: Option<&str>) {
    for (key, value) in map.iter_mut() {
        let is_config = key
            .as_str()
            .is_some_and(|name| name.eq_ignore_ascii_case("config"));
        if !is_config {
            continue;
        }
        match value {
            Value::Mapping(config) => {
                insert_if_missing(config, "provider", provider);
                insert_if_missing(config, "model", model);
            }
            Value::Null => *value = Value::Mapping(acp_config(provider, model)),
            _ => {}
        }
        return;
    }
    let _ = map.insert(
        Value::String("config".to_string()),
        Value::Mapping(acp_config(provider, model)),
    );
}

/// The ACP profile ships its own `acp` plugin entry that pins a provider/model
/// route independently of `agent-default-model`, so the overlay must patch that
/// entry too or `--profile acp` keeps the built-in route.
fn apply_acp_entry_defaults(entries: &mut Vec<Value>, provider: Option<&str>, model: Option<&str>) {
    if provider.is_none() && model.is_none() {
        return;
    }
    for entry in entries.iter_mut() {
        let Value::Mapping(map) = entry else {
            continue;
        };
        let is_acp = mapping_string_field(map, "id")
            .is_some_and(|id| id.eq_ignore_ascii_case(CORDIS_ACP_ENTRY));
        if !is_acp {
            continue;
        }
        apply_acp_config_defaults(map, provider, model);
        return;
    }
    let mut acp_entry = Mapping::new();
    let _ = acp_entry.insert(
        Value::String("id".to_string()),
        Value::String(CORDIS_ACP_ENTRY.to_string()),
    );
    let _ = acp_entry.insert(
        Value::String("config".to_string()),
        Value::Mapping(acp_config(provider, model)),
    );
    entries.push(Value::Mapping(acp_entry));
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
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(tmp_path)?;
    #[cfg(unix)]
    {
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
    }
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
        let (overlay_value, provider, model) = match &parsed {
            Value::Sequence(entries) => {
                let mut kept = filter_acp_overlay_entries(entries);
                let mut provider = None;
                let mut model = None;
                cordis_sequence_defaults(&kept, &mut provider, &mut model);
                if provider.is_none() || model.is_none() {
                    collect_sequence_defaults(&kept, &mut provider, &mut model);
                }
                apply_acp_entry_defaults(&mut kept, provider.as_deref(), model.as_deref());
                if kept.is_empty() && provider.is_none() && model.is_none() {
                    return Self::disabled();
                }
                (Value::Sequence(kept), provider, model)
            }
            _ => {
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
                (Value::Mapping(overlay), provider, model)
            }
        };
        let cordis_sequence = matches!(&overlay_value, Value::Sequence(_));
        let overlay_entries = match &overlay_value {
            Value::Sequence(entries) => entries.len(),
            _ => 0,
        };
        let content = match serde_yaml::to_string(&overlay_value) {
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
            cordis_sequence,
            overlay_entries = %overlay_entries,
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

#[cfg(test)]
mod tests {
    use super::*;

    const CORDIS_SEQUENCE_PATCH: &str = r#"- id: ui-settings-general
  name: "@deepseek-ai/dsh-client-ui-settings-general"
  config:
    welcomeNoticeVersion: 3
- id: dsh-mcp-expose
  name: "@deepseek-ai/dsh-mcp-expose"
  config:
    enabled: true
- id: agent-preset-registry
  name: "@deepseek-ai/dsh-agent-preset-registry"
  config:
    presets: []
- id: llm-deepseek
  name: "@deepseek-ai/dsh-llm-deepseek-api-key"
  config:
    baseURL: http://127.0.0.1:8787/v1
    apiKey: sk-live-plaintext-fixture
    token: raw-token-fixture
    models:
      - id: flash
        name: deepseek-v4.1-flash
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      aa:
        api: openai-completions
        baseURL: http://127.0.0.1:8787/v1
        apiKeyEnv: AA_API_KEY
        models:
          - id: baoma
            reasoningEfforts: [low, medium, high]
    secret: raw-secret-fixture
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: aa
    model: baoma
    reasoningEffort: max
"#;

    const CORDIS_SEQUENCE_PATCH_WITH_ACP: &str = r#"- id: acp
  name: "@deepseek-ai/dsh-acp"
  inject:
    - acpAppStartup
  config:
    provider: deepseek-official
- id: agent-default-model
  config:
    provider: aa
    model: baoma
"#;

    const CORDIS_SEQUENCE_PATCH_NULL_ACP_CONFIG: &str = r#"- id: acp
  config:
- id: agent-default-model
  config:
    provider: aa
    model: baoma
"#;

    const FLAT_MAPPING_PATCH: &str = concat!(
        "default_provider: legacy-flat\n",
        "default_model: legacy-model\n",
        "apiKey: flat-plaintext-fixture\n",
        "nested:\n",
        "  token: nested-plaintext-fixture\n",
    );

    const REDACTION_FIXTURE: &str = concat!(
        "apiKey: plaintext-fixture\n",
        "api_key: plaintext-fixture\n",
        "authToken: plaintext-fixture\n",
        "private_key: plaintext-fixture\n",
        "password: plaintext-fixture\n",
        "cookie: plaintext-fixture\n",
        "credential: plaintext-fixture\n",
        "secret: plaintext-fixture\n",
        "token: plaintext-fixture\n",
        "apiKeyEnv: AA_API_KEY\n",
        "api_key_env: AA_API_KEY_ALT\n",
        "baseURL: http://127.0.0.1:8787/v1\n",
    );

    fn temp_patch_dir() -> PathBuf {
        let name = format!("dsh-nexus-config-test-{}", Uuid::new_v4());
        let dir = std::env::temp_dir().join(name);
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn write_patch(dir: &Path, contents: &str) -> PathBuf {
        let path = dir.join("cordis.patch.yml");
        fs::write(&path, contents).expect("write patch");
        path
    }

    fn read_text(path: &Path) -> String {
        fs::read_to_string(path).expect("read file")
    }

    fn parse_yaml(text: &str) -> Value {
        serde_yaml::from_str(text).expect("parse yaml")
    }

    fn child_mapping<'a>(map: &'a Mapping, field: &str) -> &'a Mapping {
        let value = mapping_child(map, field);
        let Some(Value::Mapping(inner)) = value else {
            panic!("overlay entry is missing mapping field {field}");
        };
        inner
    }

    fn entry_ids(entries: &[Value]) -> Vec<String> {
        entries
            .iter()
            .filter_map(Value::as_mapping)
            .filter_map(|map| mapping_string_field(map, "id"))
            .collect()
    }

    fn entry_for<'a>(entries: &'a [Value], id: &str) -> &'a Mapping {
        for entry in entries {
            let Some(map) = entry.as_mapping() else {
                continue;
            };
            if mapping_string_field(map, "id").as_deref() == Some(id) {
                return map;
            }
        }
        panic!("overlay entry {id} must be present")
    }

    fn assert_text_field(map: &Mapping, field: &str, expected: &str) {
        let actual = mapping_string_field(map, field);
        assert_eq!(actual.as_deref(), Some(expected), "field {field}");
    }

    #[test]
    fn cordis_sequence_patch_filters_redacts_and_extracts_defaults() {
        let dir = temp_patch_dir();
        let patch_path = write_patch(&dir, CORDIS_SEQUENCE_PATCH);

        let guard = PatchOverlayGuard::from_path(&patch_path);
        assert_eq!(guard.default_provider(), Some("aa"));
        assert_eq!(guard.default_model(), Some("baoma"));

        let overlay_path = guard
            .overlay_path()
            .expect("cordis patch must produce an overlay")
            .to_path_buf();
        assert!(overlay_path.exists(), "overlay file must exist");

        let content = read_text(&overlay_path);
        let overlay = parse_yaml(&content);
        let Value::Sequence(entries) = &overlay else {
            panic!("overlay must stay a cordis top-level sequence");
        };

        let mut ids = entry_ids(entries);
        assert_eq!(ids.len(), 4);
        ids.sort();
        let expected = ["acp", "agent-default-model", "llm-deepseek", "llm-pi-ai"];
        assert_eq!(ids, expected);

        let acp = entry_for(entries, "acp");
        let acp_entry_config = child_mapping(acp, "config");
        assert_text_field(acp_entry_config, "provider", "aa");
        assert_text_field(acp_entry_config, "model", "baoma");
        let excluded_ids = [
            "ui-settings-general",
            "dsh-mcp-expose",
            "agent-preset-registry",
        ];
        for excluded_id in excluded_ids {
            let present = ids.iter().any(|id| id.as_str() == excluded_id);
            assert!(!present, "excluded entry leaked");
        }

        let pi_ai = entry_for(entries, "llm-pi-ai");
        let config = child_mapping(pi_ai, "config");
        let providers = child_mapping(config, "providers");
        let provider = child_mapping(providers, "aa");
        assert_text_field(provider, "apiKeyEnv", "AA_API_KEY");
        assert_text_field(provider, "baseURL", "http://127.0.0.1:8787/v1");

        let models_value = mapping_child(provider, "models");
        let Some(Value::Sequence(models)) = models_value else {
            panic!("providers.aa.models must survive redaction");
        };
        assert_eq!(models.len(), 1);

        assert!(content.contains("apiKeyEnv: AA_API_KEY"));
        assert!(content.contains("http://127.0.0.1:8787/v1"));
        assert!(!content.contains("sk-live-plaintext-fixture"));
        assert!(!content.contains("raw-token-fixture"));
        assert!(!content.contains("raw-secret-fixture"));
        assert!(!content.contains("apiKey:"));
        assert!(!content.contains("token:"));
        assert!(!content.contains("secret:"));

        drop(guard);
        assert!(!overlay_path.exists(), "overlay must be removed");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cordis_sequence_patch_fills_existing_acp_entry_defaults() {
        let dir = temp_patch_dir();
        let patch_path = write_patch(&dir, CORDIS_SEQUENCE_PATCH_WITH_ACP);

        let guard = PatchOverlayGuard::from_path(&patch_path);
        let overlay_path = guard
            .overlay_path()
            .expect("cordis patch must produce an overlay")
            .to_path_buf();
        let overlay = parse_yaml(&read_text(&overlay_path));
        let Value::Sequence(entries) = &overlay else {
            panic!("overlay must stay a cordis top-level sequence");
        };
        assert_eq!(entry_ids(entries).len(), 2);
        let acp_entry_config = child_mapping(entry_for(entries, "acp"), "config");
        assert_text_field(acp_entry_config, "provider", "deepseek-official");
        assert_text_field(acp_entry_config, "model", "baoma");

        drop(guard);
        assert!(!overlay_path.exists(), "overlay must be removed");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cordis_sequence_patch_fills_null_acp_config() {
        let dir = temp_patch_dir();
        let patch_path = write_patch(&dir, CORDIS_SEQUENCE_PATCH_NULL_ACP_CONFIG);

        let guard = PatchOverlayGuard::from_path(&patch_path);
        let overlay_path = guard
            .overlay_path()
            .expect("cordis patch must produce an overlay")
            .to_path_buf();
        let overlay = parse_yaml(&read_text(&overlay_path));
        let Value::Sequence(entries) = &overlay else {
            panic!("overlay must stay a cordis top-level sequence");
        };
        let acp_entry_config = child_mapping(entry_for(entries, "acp"), "config");
        assert_text_field(acp_entry_config, "provider", "aa");
        assert_text_field(acp_entry_config, "model", "baoma");

        drop(guard);
        assert!(!overlay_path.exists(), "overlay must be removed");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn flat_mapping_patch_keeps_legacy_defaults_and_strips_secrets() {
        let dir = temp_patch_dir();
        let patch_path = write_patch(&dir, FLAT_MAPPING_PATCH);

        let guard = PatchOverlayGuard::from_path(&patch_path);
        assert_eq!(guard.default_provider(), Some("legacy-flat"));
        assert_eq!(guard.default_model(), Some("legacy-model"));

        let overlay_path = guard
            .overlay_path()
            .expect("flat patch must produce an overlay")
            .to_path_buf();
        let content = read_text(&overlay_path);
        let overlay = parse_yaml(&content);
        let map = overlay.as_mapping().expect("flat mapping");
        assert_text_field(map, "default_provider", "legacy-flat");
        assert_text_field(map, "default_model", "legacy-model");
        assert!(!content.contains("flat-plaintext-fixture"));
        assert!(!content.contains("nested-plaintext-fixture"));

        drop(guard);
        assert!(!overlay_path.exists(), "overlay must be removed");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn redaction_keeps_env_references_and_strips_plaintext_secrets() {
        let parsed = parse_yaml(REDACTION_FIXTURE);
        let redacted = redact_value(&parsed);
        let map = redacted.as_mapping().expect("redacted mapping");
        for sensitive in [
            "apiKey",
            "api_key",
            "authToken",
            "private_key",
            "password",
            "cookie",
            "credential",
            "secret",
            "token",
        ] {
            let leaked = mapping_child(map, sensitive);
            assert!(leaked.is_none(), "leaked {sensitive}");
        }
        assert_text_field(map, "apiKeyEnv", "AA_API_KEY");
        assert_text_field(map, "api_key_env", "AA_API_KEY_ALT");
        assert_text_field(map, "baseURL", "http://127.0.0.1:8787/v1");
    }

    #[test]
    fn runtime_config_never_serializes_auth_token() {
        let config = RuntimeConfig {
            exports_path: Some(PathBuf::from("/tmp/exports-fixture.json")),
            auth_token: Some("plaintext-token-fixture".to_string()),
            ..RuntimeConfig::default()
        };

        let serialized = serde_json::to_value(&config).expect("serialize runtime config");
        assert!(
            serialized.get("auth_token").is_none(),
            "auth_token must never be serialized"
        );
        assert!(!serialized.to_string().contains("plaintext-token-fixture"));
        assert_eq!(
            serialized.get("exports_path"),
            Some(&serde_json::json!("/tmp/exports-fixture.json"))
        );

        let normalized = RuntimeConfig {
            auth_token: Some("   ".to_string()),
            ..RuntimeConfig::default()
        }
        .normalized();
        assert!(normalized.auth_token.is_none());
    }

    #[test]
    fn continuation_rounds_clamp_to_supported_range() {
        let too_high = RuntimeConfig {
            max_continuation_rounds: 99,
            ..RuntimeConfig::default()
        }
        .normalized();
        assert_eq!(
            too_high.max_continuation_rounds,
            MAX_CONTINUATION_ROUNDS_LIMIT
        );

        let zero = RuntimeConfig {
            max_continuation_rounds: 0,
            ..RuntimeConfig::default()
        }
        .normalized();
        assert_eq!(zero.max_continuation_rounds, 0);

        let defaults = RuntimeConfig::default();
        assert_eq!(
            defaults.max_continuation_rounds,
            DEFAULT_MAX_CONTINUATION_ROUNDS
        );
    }

    #[test]
    fn response_idle_timeout_defaults_and_zero_disables() {
        let defaults = RuntimeConfig::default();
        assert_eq!(
            defaults.response_idle_timeout_ms,
            DEFAULT_RESPONSE_IDLE_TIMEOUT_MS
        );

        let disabled = RuntimeConfig {
            response_idle_timeout_ms: 0,
            ..RuntimeConfig::default()
        }
        .normalized();
        assert_eq!(disabled.response_idle_timeout_ms, 0);
    }

    #[cfg(unix)]
    #[test]
    fn overlay_file_permissions_are_owner_only() {
        let dir = temp_patch_dir();
        let patch_path = write_patch(&dir, CORDIS_SEQUENCE_PATCH);
        let guard = PatchOverlayGuard::from_path(&patch_path);
        let overlay_path = guard
            .overlay_path()
            .expect("cordis patch must produce an overlay")
            .to_path_buf();
        let mode = fs::metadata(&overlay_path)
            .expect("overlay metadata")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600, "overlay must be owner-only");

        drop(guard);
        let _ = fs::remove_dir_all(&dir);
    }
}
