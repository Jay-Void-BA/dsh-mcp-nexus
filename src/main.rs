use std::net::IpAddr;
use std::path::PathBuf;

use clap::Parser;
use tokio::net::TcpListener;
use tracing_subscriber::EnvFilter;

use dsh_mcp_nexus::build_app;
use dsh_mcp_nexus::config::{CliArgs, PatchOverlayGuard, RuntimeConfig};
use dsh_mcp_nexus::events::{EventBus, DEFAULT_RING_CAPACITY};
use dsh_mcp_nexus::metrics::MetricsCollector;
use dsh_mcp_nexus::pool::WorkerPool;
use dsh_mcp_nexus::security;
use dsh_mcp_nexus::storage::Storage;

fn default_db_path() -> PathBuf {
    let home = std::env::var_os("HOME")
        .filter(|home| !home.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    home.join(".dsh").join("nexus").join("nexus.db")
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut stream) => {
                stream.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {}
        _ = terminate => {}
    }

    tracing::info!("shutdown signal received; draining worker pool");
}

#[cfg(unix)]
fn raise_nofile_limit() {
    const TARGET_NOFILE: libc::rlim_t = 65_536;
    const FALLBACK_NOFILE: libc::rlim_t = 10_240;

    let mut limit = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    let get_rc = unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) };
    if get_rc != 0 {
        tracing::debug!("failed to query RLIMIT_NOFILE");
        return;
    }
    if limit.rlim_cur >= TARGET_NOFILE {
        return;
    }
    let old_cur = limit.rlim_cur;
    let desired = if limit.rlim_max == libc::RLIM_INFINITY {
        TARGET_NOFILE
    } else {
        TARGET_NOFILE.min(limit.rlim_max)
    };
    if desired <= old_cur {
        return;
    }
    limit.rlim_cur = desired;
    let set_rc = unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &limit) };
    if set_rc == 0 {
        tracing::info!(
            old_cur,
            new_cur = desired,
            "raised RLIMIT_NOFILE soft limit"
        );
        return;
    }
    let fallback = if limit.rlim_max == libc::RLIM_INFINITY {
        FALLBACK_NOFILE
    } else {
        FALLBACK_NOFILE.min(limit.rlim_max)
    };
    if fallback > old_cur && fallback < desired {
        limit.rlim_cur = fallback;
        let retry_rc = unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &limit) };
        if retry_rc == 0 {
            tracing::info!(
                old_cur,
                new_cur = fallback,
                "raised RLIMIT_NOFILE soft limit to fallback cap"
            );
            return;
        }
    }
    tracing::debug!(
        old_cur,
        rlim_max = limit.rlim_max,
        "unable to raise RLIMIT_NOFILE soft limit"
    );
}

#[cfg(not(unix))]
fn raise_nofile_limit() {}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let cli = CliArgs::parse();

    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    raise_nofile_limit();

    let ip: IpAddr = security::validate_loopback_host(&cli.host).map_err(|err| {
        tracing::error!(host = %cli.host, error = %err, "invalid loopback bind host");
        err
    })?;

    let overlay_guard = match cli.patch_file.clone() {
        Some(path) => PatchOverlayGuard::load(Some(path)),
        None => PatchOverlayGuard::from_default_profile(),
    };

    let mut config = RuntimeConfig::from_cli(&cli).normalized();
    if let Err(err) = config.validate() {
        return Err(format!("invalid runtime configuration: {err}").into());
    }
    overlay_guard.apply_to(&mut config);

    let db_path = cli.db_path.clone().unwrap_or_else(default_db_path);
    if let Some(parent) = db_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let storage = Storage::open(&db_path)?;
    let events = EventBus::new(storage.clone(), DEFAULT_RING_CAPACITY);
    let metrics = MetricsCollector::new();
    let pool = WorkerPool::new(config, storage, events, metrics)
        .with_bind_addr(format!("{ip}:{}", cli.port))
        .with_overlay_path(overlay_guard.overlay_path().map(PathBuf::from))
        .with_started_at_ms(chrono::Utc::now().timestamp_millis());

    pool.start_background_tasks();

    let listener = TcpListener::bind((ip, cli.port)).await?;
    let auth_enabled = pool
        .config()
        .auth_token
        .as_deref()
        .is_some_and(|token| !token.trim().is_empty());
    tracing::info!(
        bind_addr = %listener.local_addr()?,
        db_path = %db_path.display(),
        boot_id = %pool.boot_id(),
        auth_enabled = auth_enabled,
        max_concurrency = pool.config().max_concurrency,
        max_continuation_rounds = pool.config().max_continuation_rounds,
        response_idle_timeout_ms = pool.config().response_idle_timeout_ms,
        default_provider = %pool.config().default_provider,
        default_model = %pool.config().default_model,
        "dsh-mcp-nexus gateway listening"
    );

    let app = build_app(pool.clone());
    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await?;

    pool.shutdown_all().await;
    tracing::info!("worker pool drained; releasing overlay");

    // Keep the temporary cordis overlay alive until after shutdown so the
    // overlay file is removed only once all workers have exited.
    drop(overlay_guard);
    tracing::info!(boot_id = %pool.boot_id(), "graceful shutdown complete; exiting");
    Ok(())
}
