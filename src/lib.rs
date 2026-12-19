//! DSH MCP Nexus — loopback gateway supervising DSH ACP worker pools.
//!
//! This crate exposes the worker pool, storage, event bus, metrics, ACP
//! transport, MCP (JSON-RPC 2.0) endpoints and the Axum HTTP/WebSocket API.

pub mod acp;
pub mod api;
pub mod config;
pub mod events;
pub mod mcp;
pub mod metrics;
pub mod models;
pub mod pool;
pub mod security;
pub mod storage;

pub use crate::api::{build_app, build_router, AppState};
