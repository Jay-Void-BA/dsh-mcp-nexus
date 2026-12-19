use std::collections::VecDeque;
use std::fmt;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};

use serde_json::Value;
use tokio::sync::broadcast;

use crate::models::WsEnvelope;
use crate::storage::Storage;

pub const DEFAULT_RING_CAPACITY: usize = 10_000;
pub const BROADCAST_CAPACITY: usize = 2048;
pub const POOL_METRICS_EVENT_TYPE: &str = "pool_metrics";

#[derive(Debug, Clone)]
pub enum ReplayResult {
    UpToDate {
        latest_seq: u64,
    },
    Events {
        from_seq: u64,
        to_seq: u64,
        events: Vec<WsEnvelope>,
    },
    GapExceeded {
        requested_seq: u64,
        oldest_available_seq: u64,
        latest_seq: u64,
        dropped_count: u64,
    },
}

#[derive(Clone)]
pub struct EventBus {
    seq: Arc<AtomicU64>,
    ring: Arc<RwLock<VecDeque<WsEnvelope>>>,
    ring_capacity: usize,
    tx: broadcast::Sender<WsEnvelope>,
    storage: Storage,
    publish_lock: Arc<Mutex<()>>,
}

impl fmt::Debug for EventBus {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let ring_len = self
            .ring
            .read()
            .map(|ring| ring.len())
            .unwrap_or_default();
        f.debug_struct("EventBus")
            .field("latest_seq", &self.latest_seq())
            .field("ring_len", &ring_len)
            .field("ring_capacity", &self.ring_capacity)
            .finish()
    }
}

impl EventBus {
    pub fn new(storage: Storage, ring_capacity: usize) -> Self {
        let initial_seq = match storage.max_seq_id() {
            Ok(value) => value,
            Err(err) => {
                tracing::warn!(
                    error = %err,
                    "failed to restore event sequence from storage; starting at 0"
                );
                0
            }
        };
        let (tx, _rx) = broadcast::channel(BROADCAST_CAPACITY);
        Self {
            seq: Arc::new(AtomicU64::new(initial_seq)),
            ring: Arc::new(RwLock::new(VecDeque::new())),
            ring_capacity: ring_capacity.max(1),
            tx,
            storage,
            publish_lock: Arc::new(Mutex::new(())),
        }
    }

    pub fn latest_seq(&self) -> u64 {
        self.seq.load(Ordering::SeqCst)
    }

    pub fn publish(
        &self,
        event_type: &str,
        session_id: Option<String>,
        batch_id: Option<String>,
        payload: Value,
    ) -> WsEnvelope {
        let _publish_guard = self
            .publish_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let seq_id = self.seq.fetch_add(1, Ordering::SeqCst) + 1;
        let envelope = WsEnvelope {
            seq_id,
            ts_ms: chrono::Utc::now().timestamp_millis(),
            event_type: event_type.to_string(),
            session_id,
            batch_id,
            payload,
        };

        {
            let mut ring = self
                .ring
                .write()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            ring.push_back(envelope.clone());
            while ring.len() > self.ring_capacity {
                ring.pop_front();
            }
        }

        if event_type != POOL_METRICS_EVENT_TYPE {
            let persist_result = self.storage.insert_event(&envelope);
            if let Err(err) = persist_result {
                tracing::warn!(
                    seq_id = envelope.seq_id,
                    event_type = %envelope.event_type,
                    error = %err,
                    "failed to persist event"
                );
            }
        }

        let _ = self.tx.send(envelope.clone());
        envelope
    }

    pub fn subscribe(&self) -> broadcast::Receiver<WsEnvelope> {
        self.tx.subscribe()
    }

    pub fn replay_since(&self, last_event_id: u64) -> ReplayResult {
        let _publish_guard = self
            .publish_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let latest_seq = self.latest_seq();
        if last_event_id >= latest_seq {
            return ReplayResult::UpToDate { latest_seq };
        }

        let ring = self
            .ring
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(oldest_available_seq) = ring.front().map(|env| env.seq_id) else {
            let oldest_available_seq = latest_seq.saturating_add(1);
            return ReplayResult::GapExceeded {
                requested_seq: last_event_id,
                oldest_available_seq,
                latest_seq,
                dropped_count: oldest_available_seq
                    .saturating_sub(last_event_id.saturating_add(1)),
            };
        };

        if last_event_id.saturating_add(1) < oldest_available_seq {
            return ReplayResult::GapExceeded {
                requested_seq: last_event_id,
                oldest_available_seq,
                latest_seq,
                dropped_count: oldest_available_seq
                    .saturating_sub(last_event_id.saturating_add(1)),
            };
        }

        let events: Vec<WsEnvelope> = ring
            .iter()
            .filter(|env| env.seq_id > last_event_id)
            .cloned()
            .collect();
        drop(ring);

        let from_seq = events.first().map(|env| env.seq_id);
        let to_seq = events.last().map(|env| env.seq_id);
        match (from_seq, to_seq) {
            (Some(from_seq), Some(to_seq)) => ReplayResult::Events {
                from_seq,
                to_seq,
                events,
            },
            _ => ReplayResult::UpToDate { latest_seq },
        }
    }
}
