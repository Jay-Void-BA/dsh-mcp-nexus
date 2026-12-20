use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use crate::models::PoolMetrics;

pub const METRICS_HISTORY_CAPACITY: usize = 300;
pub const METRICS_HISTORY_60S: usize = 60;

const UPSTREAM_WINDOW: Duration = Duration::from_secs(60);
const UPSTREAM_PROBE_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_PROBE_SAMPLES: usize = 4096;
const MAX_STATUS_LINE_BYTES: usize = 4096;
const UPSTREAM_USER_AGENT: &str = concat!("dsh-mcp-nexus/", env!("CARGO_PKG_VERSION"));

#[derive(Debug, Clone)]
struct ProbeSample {
    at: Instant,
    latency_ms: u64,
    status: Option<u16>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct UpstreamProbeSnapshot {
    pub healthy: bool,
    pub last_status: Option<u16>,
    pub p50_ms: u64,
    pub p95_ms: u64,
    pub count_429_1m: u64,
    pub err_rate_1m: f64,
    pub sample_count_1m: usize,
}

#[derive(Debug, Clone, Default)]
pub struct UpstreamProbeStats {
    samples: Arc<Mutex<VecDeque<ProbeSample>>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpstreamProbeResult {
    pub upstream_url: String,
    pub healthy: bool,
    pub status_code: Option<u16>,
    pub latency_ms: u64,
    pub error: Option<String>,
    pub stats: UpstreamProbeSnapshot,
}

struct ProbeTarget {
    connect_host: String,
    port: u16,
    host_header: String,
    request_path: String,
}

impl UpstreamProbeStats {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn record_upstream_sample(&self, latency_ms: u64, status_code: Option<u16>) {
        let mut samples = self
            .samples
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        push_probe_sample(&mut samples, latency_ms, status_code);
    }

    fn record_and_snapshot(
        &self,
        latency_ms: u64,
        status_code: Option<u16>,
    ) -> UpstreamProbeSnapshot {
        let mut samples = self
            .samples
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        push_probe_sample(&mut samples, latency_ms, status_code);
        compute_probe_snapshot(&samples)
    }

    pub fn snapshot(&self) -> UpstreamProbeSnapshot {
        let mut samples = self
            .samples
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let now = Instant::now();
        prune_probe_samples(&mut samples, now);
        compute_probe_snapshot(&samples)
    }

    pub fn p50_ms(&self) -> u64 {
        self.snapshot().p50_ms
    }

    pub fn p95_ms(&self) -> u64 {
        self.snapshot().p95_ms
    }

    pub fn count_429_1m(&self) -> u64 {
        self.snapshot().count_429_1m
    }

    pub fn err_rate_1m(&self) -> f64 {
        self.snapshot().err_rate_1m
    }

    pub fn healthy(&self) -> bool {
        self.snapshot().healthy
    }

    pub fn last_status(&self) -> Option<u16> {
        self.snapshot().last_status
    }

    pub async fn probe(&self, upstream_url: &str) -> UpstreamProbeResult {
        let started = Instant::now();
        let (status_code, error) = probe_upstream_http(upstream_url).await;
        let latency_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
        let stats = self.record_and_snapshot(latency_ms, status_code);
        UpstreamProbeResult {
            upstream_url: upstream_url.to_string(),
            healthy: stats.healthy,
            status_code,
            latency_ms,
            error,
            stats,
        }
    }
}

fn prune_probe_samples(samples: &mut VecDeque<ProbeSample>, now: Instant) {
    while let Some(front) = samples.front() {
        if now.saturating_duration_since(front.at) > UPSTREAM_WINDOW {
            samples.pop_front();
        } else {
            break;
        }
    }
}

fn push_probe_sample(
    samples: &mut VecDeque<ProbeSample>,
    latency_ms: u64,
    status_code: Option<u16>,
) {
    let now = Instant::now();
    samples.push_back(ProbeSample {
        at: now,
        latency_ms,
        status: status_code,
    });
    prune_probe_samples(samples, now);
    while samples.len() > MAX_PROBE_SAMPLES {
        samples.pop_front();
    }
}

fn percentile_nearest_rank(sorted_latencies: &[u64], percentile: usize) -> u64 {
    if sorted_latencies.is_empty() {
        return 0;
    }
    let count = sorted_latencies.len();
    let rank = (percentile * count).div_ceil(100);
    let index = rank.saturating_sub(1).min(count - 1);
    sorted_latencies[index]
}

fn compute_probe_snapshot(samples: &VecDeque<ProbeSample>) -> UpstreamProbeSnapshot {
    let count = samples.len();
    if count == 0 {
        return UpstreamProbeSnapshot::default();
    }
    let mut latencies: Vec<u64> = samples.iter().map(|sample| sample.latency_ms).collect();
    latencies.sort_unstable();
    let p50_ms = percentile_nearest_rank(&latencies, 50);
    let p95_ms = percentile_nearest_rank(&latencies, 95);

    let mut count_429_1m = 0u64;
    let mut error_count = 0u64;
    for sample in samples {
        match sample.status {
            Some(429) => count_429_1m += 1,
            Some(code) if code >= 500 => error_count += 1,
            None => error_count += 1,
            _ => {}
        }
    }
    let last_status = samples.back().and_then(|sample| sample.status);
    let healthy = matches!(last_status, Some(code) if (200..500).contains(&code) && code != 429);
    UpstreamProbeSnapshot {
        healthy,
        last_status,
        p50_ms,
        p95_ms,
        count_429_1m,
        err_rate_1m: error_count as f64 / count as f64,
        sample_count_1m: count,
    }
}

async fn probe_upstream_http(upstream_url: &str) -> (Option<u16>, Option<String>) {
    let target = match parse_probe_target(upstream_url) {
        Ok(target) => target,
        Err(err) => return (None, Some(err)),
    };
    let exchange = async {
        let mut stream = TcpStream::connect((target.connect_host.as_str(), target.port))
            .await
            .map_err(|err| {
                format!(
                    "connect {}:{} failed: {err}",
                    target.connect_host, target.port
                )
            })?;
        let request = format!(
            concat!(
                "GET {} HTTP/1.1\r\nHost: {}\r\nUser-Agent: {}\r\n",
                "Accept: application/json\r\nConnection: close\r\n\r\n"
            ),
            target.request_path, target.host_header, UPSTREAM_USER_AGENT
        );
        stream
            .write_all(request.as_bytes())
            .await
            .map_err(|err| format!("write failed: {err}"))?;
        stream
            .flush()
            .await
            .map_err(|err| format!("flush failed: {err}"))?;
        let mut buffer: Vec<u8> = Vec::with_capacity(256);
        let mut chunk = [0u8; 256];
        loop {
            let read = stream
                .read(&mut chunk)
                .await
                .map_err(|err| format!("read failed: {err}"))?;
            if read == 0 {
                break;
            }
            buffer.extend_from_slice(&chunk[..read]);
            if buffer.windows(2).any(|window| window == b"\r\n")
                || buffer.len() >= MAX_STATUS_LINE_BYTES
            {
                break;
            }
        }
        parse_http_status(&buffer)
    };

    match tokio::time::timeout(UPSTREAM_PROBE_TIMEOUT, exchange).await {
        Ok(Ok(status_code)) => (Some(status_code), None),
        Ok(Err(err)) => (None, Some(err)),
        Err(_) => (None, Some("upstream probe timed out".to_string())),
    }
}

fn parse_http_status(buffer: &[u8]) -> Result<u16, String> {
    if buffer.is_empty() {
        return Err("empty HTTP response".to_string());
    }
    let line_end = buffer
        .iter()
        .position(|byte| *byte == b'\r' || *byte == b'\n')
        .unwrap_or(buffer.len());
    let line = String::from_utf8_lossy(&buffer[..line_end]);
    let mut parts = line.split_whitespace();
    let version = parts.next().unwrap_or("");
    if !version.starts_with("HTTP/") {
        return Err(format!("invalid HTTP status line: {line}"));
    }
    let code_text = parts
        .next()
        .ok_or_else(|| format!("missing HTTP status code: {line}"))?;
    let status_code: u16 = code_text
        .parse()
        .map_err(|_| format!("invalid HTTP status code: {line}"))?;
    if !(100..=599).contains(&status_code) {
        return Err(format!("HTTP status code out of range: {status_code}"));
    }
    Ok(status_code)
}

fn parse_probe_target(raw: &str) -> Result<ProbeTarget, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("upstream url is empty".to_string());
    }
    let Some(scheme_prefix) = trimmed.get(..7) else {
        return Err(format!("unsupported upstream url scheme: {trimmed}"));
    };
    if !scheme_prefix.eq_ignore_ascii_case("http://") {
        if let Some(https_prefix) = trimmed.get(..8) {
            if https_prefix.eq_ignore_ascii_case("https://") {
                return Err("https upstream url is not supported by native probe".to_string());
            }
        }
        return Err(format!("unsupported upstream url scheme: {trimmed}"));
    }
    let after_scheme = &trimmed[7..];
    let (authority, path_and_more) = match after_scheme.find('/') {
        Some(index) => (&after_scheme[..index], &after_scheme[index..]),
        None => (after_scheme, ""),
    };
    if authority.is_empty() {
        return Err(format!("upstream url is missing a host: {trimmed}"));
    }
    if authority.contains('@') || authority.contains('?') || authority.contains('#') {
        return Err(format!("invalid upstream url authority: {authority}"));
    }
    if authority
        .chars()
        .any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return Err(format!(
            "upstream url authority contains invalid characters: {authority}"
        ));
    }
    let base_path = path_and_more.split(['?', '#']).next().unwrap_or("");
    if base_path
        .chars()
        .any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return Err(format!(
            "upstream url path contains invalid characters: {base_path}"
        ));
    }
    let (connect_host, port) = parse_authority_host_port(authority)?;
    let base_trimmed = base_path.trim_end_matches('/');
    let request_path = if base_trimmed.is_empty() {
        "/models".to_string()
    } else {
        format!("{base_trimmed}/models")
    };
    Ok(ProbeTarget {
        connect_host,
        port,
        host_header: authority.to_string(),
        request_path,
    })
}

fn parse_authority_host_port(authority: &str) -> Result<(String, u16), String> {
    if let Some(rest) = authority.strip_prefix('[') {
        let Some(close) = rest.find(']') else {
            return Err(format!(
                "invalid bracketed host in upstream url: {authority}"
            ));
        };
        let host = &rest[..close];
        let remainder = &rest[close + 1..];
        if host.is_empty() {
            return Err(format!("empty host in upstream url: {authority}"));
        }
        let port = if remainder.is_empty() {
            80
        } else {
            let Some(port_text) = remainder.strip_prefix(':') else {
                return Err(format!("invalid port in upstream url: {authority}"));
            };
            parse_upstream_port(port_text)?
        };
        return Ok((host.to_string(), port));
    }
    if let Some((host, port_text)) = authority.split_once(':') {
        if host.is_empty() || host.contains(':') || port_text.contains(':') {
            return Err(format!("invalid host/port in upstream url: {authority}"));
        }
        return Ok((host.to_string(), parse_upstream_port(port_text)?));
    }
    Ok((authority.to_string(), 80))
}

fn parse_upstream_port(raw: &str) -> Result<u16, String> {
    let port: u16 = raw
        .parse()
        .map_err(|_| format!("invalid port in upstream url: {raw}"))?;
    if port == 0 {
        return Err(format!("invalid port in upstream url: {raw}"));
    }
    Ok(port)
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
pub struct ProcessResourceSample {
    pub rss_mb: f64,
    pub open_fds: u64,
    pub fd_limit: u64,
}

#[derive(Debug)]
struct ResourceCacheState {
    latest: ProcessResourceSample,
    refresh_pending: bool,
    last_refresh: Option<Instant>,
}

#[derive(Debug)]
struct ResourceRequest {
    cache: Weak<Mutex<ResourceCacheState>>,
    gateway_pid: u32,
    worker_pids: Vec<u32>,
}

// `collect` only reads this cache and enqueues one coalesced refresh per tick;
// the single sampler thread performs all potentially slow `/proc`/libproc IO.
const RESOURCE_REFRESH_INTERVAL: Duration = Duration::from_millis(900);
type ResourceSenderEntry = (u64, mpsc::Sender<ResourceRequest>);
type ResourceRequestSlot = OnceLock<Mutex<Option<ResourceSenderEntry>>>;
static RESOURCE_REQUEST_TX: ResourceRequestSlot = OnceLock::new();
static RESOURCE_SENDER_GEN: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone)]
pub struct ProcessResourceCollector {
    gateway_pid: u32,
    cache: Arc<Mutex<ResourceCacheState>>,
}

impl Default for ProcessResourceCollector {
    fn default() -> Self {
        Self::new()
    }
}

impl ProcessResourceCollector {
    pub fn new() -> Self {
        Self::with_gateway_pid(std::process::id())
    }

    pub fn with_gateway_pid(gateway_pid: u32) -> Self {
        let rss_mb = if gateway_pid == 0 {
            0.0
        } else {
            rss_mb_for_pids(&[gateway_pid])
        };
        let initial = ProcessResourceSample {
            rss_mb,
            open_fds: 0,
            fd_limit: fd_limit_value(),
        };
        let collector = Self {
            gateway_pid,
            cache: Arc::new(Mutex::new(ResourceCacheState {
                latest: initial,
                refresh_pending: false,
                last_refresh: None,
            })),
        };
        collector.request_and_latest(&[]);
        collector
    }

    pub fn gateway_pid(&self) -> u32 {
        self.gateway_pid
    }

    pub fn collect(&self, worker_pids: &[u32]) -> ProcessResourceSample {
        self.request_and_latest(worker_pids)
    }

    pub fn rss_mb(&self, worker_pids: &[u32]) -> f64 {
        self.request_and_latest(worker_pids).rss_mb
    }

    pub fn open_fds(&self) -> u64 {
        self.latest_sample().open_fds
    }

    pub fn fd_limit(&self) -> u64 {
        self.latest_sample().fd_limit
    }

    fn latest_sample(&self) -> ProcessResourceSample {
        let cache = self
            .cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        cache.latest
    }

    fn request_and_latest(&self, worker_pids: &[u32]) -> ProcessResourceSample {
        let mut cache = self
            .cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let stale = cache
            .last_refresh
            .is_none_or(|last| last.elapsed() >= RESOURCE_REFRESH_INTERVAL);
        if cache.refresh_pending || !stale {
            return cache.latest;
        }
        cache.refresh_pending = true;
        let request = ResourceRequest {
            cache: Arc::downgrade(&self.cache),
            gateway_pid: self.gateway_pid,
            worker_pids: worker_pids.to_vec(),
        };
        let latest = cache.latest;
        drop(cache);
        if let Some((gen, sender)) = resource_request_sender() {
            if sender.send(request).is_ok() {
                return latest;
            }
            clear_resource_request_sender(gen);
        }
        let mut cache = self
            .cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        cache.refresh_pending = false;
        latest
    }
}

impl ResourceRequest {
    fn execute(self) {
        let Some(shared) = self.cache.upgrade() else {
            return;
        };
        let sample = sample_resources(self.gateway_pid, &self.worker_pids);
        let mut cache = shared
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        cache.latest = sample;
        cache.refresh_pending = false;
        cache.last_refresh = Some(Instant::now());
    }
}

fn resource_request_sender() -> Option<(u64, mpsc::Sender<ResourceRequest>)> {
    let slot = RESOURCE_REQUEST_TX.get_or_init(|| Mutex::new(None));
    let mut slot = slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some((gen, sender)) = slot.as_ref() {
        return Some((*gen, sender.clone()));
    }
    let (sender, receiver) = mpsc::channel::<ResourceRequest>();
    let spawn = std::thread::Builder::new()
        .name("dsh-resource-sampler".to_string())
        .spawn(move || {
            while let Ok(request) = receiver.recv() {
                request.execute();
            }
        });
    match spawn {
        Ok(_) => {
            let gen = RESOURCE_SENDER_GEN.fetch_add(1, Ordering::Relaxed);
            *slot = Some((gen, sender.clone()));
            Some((gen, sender))
        }
        Err(error) => {
            tracing::warn!(error = %error, "failed to start resource sampler thread");
            None
        }
    }
}

fn clear_resource_request_sender(dead_gen: u64) {
    let Some(slot) = RESOURCE_REQUEST_TX.get() else {
        return;
    };
    let mut slot = slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if slot.as_ref().is_some_and(|(gen, _)| *gen == dead_gen) {
        *slot = None;
    }
}

fn sample_resources(gateway_pid: u32, worker_pids: &[u32]) -> ProcessResourceSample {
    let pids = collect_target_pids(gateway_pid, worker_pids);
    let (rss_mb, open_fds) = if pids.is_empty() {
        (0.0, 0)
    } else {
        (rss_mb_for_pids(&pids), open_fd_count_for_pids(&pids))
    };
    ProcessResourceSample {
        rss_mb,
        open_fds,
        fd_limit: fd_limit_value(),
    }
}

fn collect_target_pids(gateway_pid: u32, worker_pids: &[u32]) -> Vec<u32> {
    let mut pids = Vec::with_capacity(worker_pids.len() + 1);
    if gateway_pid != 0 {
        pids.push(gateway_pid);
    }
    for pid in worker_pids {
        if *pid != 0 && !pids.contains(pid) {
            pids.push(*pid);
        }
    }
    pids
}

#[cfg(target_os = "linux")]
fn rss_mb_for_pids(pids: &[u32]) -> f64 {
    let page_size = page_size_bytes();
    let mut total_bytes = 0u64;
    let mut parsed_any = false;
    for pid in pids {
        if let Some(bytes) = linux_process_rss_bytes(*pid, page_size) {
            total_bytes = total_bytes.saturating_add(bytes);
            parsed_any = true;
        }
    }
    if parsed_any {
        total_bytes as f64 / (1024.0 * 1024.0)
    } else if pids.contains(&std::process::id()) {
        current_process_rss_mb()
    } else {
        0.0
    }
}

#[cfg(target_os = "macos")]
fn rss_mb_for_pids(pids: &[u32]) -> f64 {
    let mut total_bytes = 0u64;
    let mut parsed_any = false;
    for pid in pids {
        let Ok(pid) = i32::try_from(*pid) else {
            continue;
        };
        let mut info: libc::rusage_info_v2 = unsafe { std::mem::zeroed() };
        let rc = unsafe {
            libc::proc_pid_rusage(
                pid,
                libc::RUSAGE_INFO_V2,
                &mut info as *mut _ as *mut libc::rusage_info_t,
            )
        };
        if rc == 0 {
            total_bytes = total_bytes.saturating_add(info.ri_phys_footprint);
            parsed_any = true;
        }
    }
    if parsed_any {
        total_bytes as f64 / (1024.0 * 1024.0)
    } else if pids.contains(&std::process::id()) {
        current_process_rss_mb()
    } else {
        0.0
    }
}

#[cfg(all(unix, not(any(target_os = "linux", target_os = "macos"))))]
fn rss_mb_for_pids(pids: &[u32]) -> f64 {
    if pids.contains(&std::process::id()) {
        current_process_rss_mb()
    } else {
        0.0
    }
}

#[cfg(not(unix))]
fn rss_mb_for_pids(_pids: &[u32]) -> f64 {
    0.0
}

#[cfg(target_os = "linux")]
fn page_size_bytes() -> u64 {
    let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
    u64::try_from(page_size).unwrap_or(4096).max(1)
}

#[cfg(target_os = "linux")]
fn linux_process_rss_bytes(pid: u32, page_size: u64) -> Option<u64> {
    let statm = std::fs::read_to_string(format!("/proc/{pid}/statm")).ok()?;
    let resident_pages = statm.split_ascii_whitespace().nth(1)?.parse::<u64>().ok()?;
    Some(resident_pages.saturating_mul(page_size))
}

#[cfg(unix)]
fn current_process_rss_mb() -> f64 {
    let mut usage: libc::rusage = unsafe { std::mem::zeroed() };
    let rc = unsafe { libc::getrusage(libc::RUSAGE_SELF, &mut usage) };
    if rc != 0 {
        return 0.0;
    }
    let raw_rss = (usage.ru_maxrss as f64).max(0.0);
    if cfg!(target_os = "macos") {
        raw_rss / (1024.0 * 1024.0)
    } else {
        raw_rss / 1024.0
    }
}

#[cfg(unix)]
fn open_fd_count_for_pids(pids: &[u32]) -> u64 {
    let mut total = 0u64;
    for pid in pids {
        total = total.saturating_add(open_fd_count_for_pid(*pid));
    }
    if total == 0 && pids.contains(&std::process::id()) {
        return count_dev_fd();
    }
    total
}

#[cfg(unix)]
fn count_dev_fd() -> u64 {
    match std::fs::read_dir("/dev/fd") {
        Ok(entries) => entries.filter_map(|entry| entry.ok()).count() as u64,
        Err(_) => 0,
    }
}

#[cfg(target_os = "linux")]
fn open_fd_count_for_pid(pid: u32) -> u64 {
    match std::fs::read_dir(format!("/proc/{pid}/fd")) {
        Ok(entries) => entries.filter_map(|entry| entry.ok()).count() as u64,
        Err(_) => 0,
    }
}

#[cfg(target_os = "macos")]
fn open_fd_count_for_pid(pid: u32) -> u64 {
    const MAX_PROC_FDS: usize = 16 * 1024;
    let Ok(pid) = i32::try_from(pid) else {
        return 0;
    };
    let fd_size = std::mem::size_of::<libc::proc_fdinfo>();
    if fd_size == 0 {
        return 0;
    }
    let mut capacity = 1024usize;
    loop {
        let buffer_len = capacity.saturating_mul(fd_size);
        let Ok(buffer_len_i32) = i32::try_from(buffer_len) else {
            return 0;
        };
        let mut buffer: Vec<libc::proc_fdinfo> = Vec::with_capacity(capacity);
        buffer.resize_with(capacity, || unsafe { std::mem::zeroed() });
        let rc = unsafe {
            libc::proc_pidinfo(
                pid,
                libc::PROC_PIDLISTFDS,
                0,
                buffer.as_mut_ptr().cast(),
                buffer_len_i32,
            )
        };
        if rc <= 0 {
            return 0;
        }
        let written = rc as usize;
        if written < buffer_len || capacity >= MAX_PROC_FDS {
            return (written / fd_size) as u64;
        }
        capacity = capacity.saturating_mul(2).min(MAX_PROC_FDS);
    }
}

#[cfg(all(unix, not(any(target_os = "linux", target_os = "macos"))))]
fn open_fd_count_for_pid(pid: u32) -> u64 {
    if pid == std::process::id() {
        count_dev_fd()
    } else {
        0
    }
}

#[cfg(not(unix))]
fn open_fd_count_for_pids(_pids: &[u32]) -> u64 {
    0
}

#[cfg(unix)]
#[allow(clippy::unnecessary_cast)]
fn fd_limit_value() -> u64 {
    let mut limit = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    let rc = unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) };
    if rc != 0 {
        return 0;
    }
    limit.rlim_cur as u64
}

#[cfg(not(unix))]
fn fd_limit_value() -> u64 {
    0
}

#[derive(Debug, Clone)]
pub struct MetricsCollector {
    history: Arc<Mutex<VecDeque<PoolMetrics>>>,
    upstream: UpstreamProbeStats,
}

impl Default for MetricsCollector {
    fn default() -> Self {
        Self::new()
    }
}

impl MetricsCollector {
    pub fn new() -> Self {
        Self {
            history: Arc::new(Mutex::new(VecDeque::with_capacity(
                METRICS_HISTORY_CAPACITY,
            ))),
            upstream: UpstreamProbeStats::new(),
        }
    }

    pub fn record_snapshot(&self, sample: PoolMetrics) {
        let mut history = self
            .history
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        history.push_back(sample);
        while history.len() > METRICS_HISTORY_CAPACITY {
            history.pop_front();
        }
    }

    pub fn history_60s(&self) -> Vec<PoolMetrics> {
        let history = self
            .history
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let skip = history.len().saturating_sub(METRICS_HISTORY_60S);
        history.iter().skip(skip).cloned().collect()
    }

    pub fn history(&self) -> Vec<PoolMetrics> {
        let history = self
            .history
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        history.iter().cloned().collect()
    }

    pub fn latest(&self) -> Option<PoolMetrics> {
        let history = self
            .history
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        history.back().cloned()
    }

    pub async fn probe_upstream_once(&self, upstream_url: &str) -> UpstreamProbeResult {
        self.upstream.probe(upstream_url).await
    }

    pub fn record_upstream_sample(&self, latency_ms: u64, status_code: Option<u16>) {
        self.upstream
            .record_upstream_sample(latency_ms, status_code);
    }

    pub fn upstream_stats(&self) -> UpstreamProbeSnapshot {
        self.upstream.snapshot()
    }

    pub fn upstream_probe_stats(&self) -> UpstreamProbeStats {
        self.upstream.clone()
    }
}
