use std::collections::VecDeque;
use std::fmt;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, SyncSender, TrySendError};
use std::sync::{Arc, Mutex, RwLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde_json::Value;
use tokio::sync::broadcast;

use crate::models::WsEnvelope;
use crate::storage::{EventFlusher, Storage, StorageError};

pub const DEFAULT_RING_CAPACITY: usize = 10_000;
pub const BROADCAST_CAPACITY: usize = 2048;
pub const EVENT_WRITER_QUEUE_CAPACITY: usize = 8_192;
pub const POOL_METRICS_EVENT_TYPE: &str = "pool_metrics";

const EVENT_WRITER_BATCH_SIZE: usize = 256;
const EVENT_WRITER_BATCH_WINDOW: Duration = Duration::from_millis(5);
const EVENT_WRITER_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);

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

enum WriterMsg {
    Persist(WsEnvelope),
    Flush(SyncSender<Result<(), String>>),
    Shutdown,
}

struct EventWriter {
    tx: SyncSender<WriterMsg>,
    thread: Mutex<Option<JoinHandle<()>>>,
    dropped: AtomicU64,
    publish_lock: Arc<Mutex<()>>,
}

impl EventWriter {
    fn spawn(storage: Storage, publish_lock: Arc<Mutex<()>>) -> Self {
        let (tx, rx) = mpsc::sync_channel(EVENT_WRITER_QUEUE_CAPACITY);
        let thread = thread::Builder::new()
            .name("nexus-event-writer".to_string())
            .spawn(move || writer_loop(rx, storage))
            .map_err(|err| {
                tracing::error!(error = %err, "failed to spawn event writer thread");
                err
            })
            .ok();
        Self {
            tx,
            thread: Mutex::new(thread),
            dropped: AtomicU64::new(0),
            publish_lock,
        }
    }

    fn enqueue(&self, envelope: WsEnvelope) {
        match self.tx.try_send(WriterMsg::Persist(envelope)) {
            Ok(()) => {}
            Err(TrySendError::Full(_)) => {
                self.dropped.fetch_add(1, Ordering::SeqCst);
                tracing::error!("event writer queue is full; dropping event persistence");
            }
            Err(TrySendError::Disconnected(_)) => {
                self.dropped.fetch_add(1, Ordering::SeqCst);
                tracing::warn!("event writer is stopped; dropping event persistence");
            }
        }
    }

    fn flush(&self) -> Result<(), StorageError> {
        // Serialize with in-flight publishers so their enqueue happens before
        // the writer's flush marker; without this a publish could slip behind
        // the marker and remain unpersisted when flush returns.
        let _publish_guard = self
            .publish_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let (ack_tx, ack_rx) = mpsc::sync_channel(1);
        self.tx
            .send(WriterMsg::Flush(ack_tx))
            .map_err(|_| StorageError::EventWriterUnavailable)?;
        let persisted = match ack_rx.recv() {
            Ok(Ok(())) => Ok(()),
            Ok(Err(message)) => Err(StorageError::EventWriter(message)),
            Err(_) => Err(StorageError::EventWriterUnavailable),
        };
        let dropped = self.dropped.swap(0, Ordering::SeqCst);
        if dropped > 0 {
            return Err(StorageError::EventWriter(format!(
                "{dropped} events dropped before flush"
            )));
        }
        persisted
    }
}

impl EventFlusher for EventWriter {
    fn flush_events(&self) -> Result<(), StorageError> {
        self.flush()
    }
}

impl Drop for EventWriter {
    fn drop(&mut self) {
        let _ = self.tx.try_send(WriterMsg::Shutdown);
        let handle = {
            let mut guard = self
                .thread
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.take()
        };
        let Some(handle) = handle else {
            return;
        };
        // Bounded wait: a caller dropping the last bus while holding the
        // storage mutex must not deadlock against a writer waiting on it.
        let deadline = Instant::now() + EVENT_WRITER_DRAIN_TIMEOUT;
        while !handle.is_finished() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(2));
        }
        if handle.is_finished() {
            let _ = handle.join();
        }
    }
}

fn writer_loop(rx: Receiver<WriterMsg>, storage: Storage) {
    let mut last_error: Option<String> = None;
    loop {
        let Ok(first) = rx.recv() else {
            break;
        };
        let mut batch: Vec<WsEnvelope> = Vec::new();
        let mut flush_ack: Option<SyncSender<Result<(), String>>> = None;
        let mut stop = false;
        match first {
            WriterMsg::Persist(envelope) => batch.push(envelope),
            WriterMsg::Flush(ack) => {
                send_flush_ack(ack, &mut last_error);
                continue;
            }
            WriterMsg::Shutdown => break,
        }

        let deadline = Instant::now() + EVENT_WRITER_BATCH_WINDOW;
        while batch.len() < EVENT_WRITER_BATCH_SIZE {
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            match rx.recv_timeout(deadline.saturating_duration_since(now)) {
                Ok(WriterMsg::Persist(envelope)) => batch.push(envelope),
                Ok(WriterMsg::Flush(ack)) => {
                    flush_ack = Some(ack);
                    break;
                }
                Ok(WriterMsg::Shutdown) => {
                    stop = true;
                    break;
                }
                Err(RecvTimeoutError::Timeout) => break,
                Err(RecvTimeoutError::Disconnected) => {
                    stop = true;
                    break;
                }
            }
        }

        persist_batch(&storage, &batch, &mut last_error);
        if let Some(ack) = flush_ack {
            send_flush_ack(ack, &mut last_error);
        }
        if stop {
            break;
        }
    }
}

fn persist_batch(storage: &Storage, batch: &[WsEnvelope], last_error: &mut Option<String>) {
    if batch.is_empty() {
        return;
    }
    if let Err(err) = storage.insert_events_batch(batch) {
        tracing::warn!(
            count = batch.len(),
            error = %err,
            "failed to persist event batch"
        );
        *last_error = Some(err.to_string());
    }
}

fn send_flush_ack(ack: SyncSender<Result<(), String>>, last_error: &mut Option<String>) {
    let result = match last_error.take() {
        Some(err) => Err(err),
        None => Ok(()),
    };
    let _ = ack.send(result);
}

#[derive(Clone)]
pub struct EventBus {
    seq: Arc<AtomicU64>,
    ring: Arc<RwLock<VecDeque<WsEnvelope>>>,
    ring_capacity: usize,
    tx: broadcast::Sender<WsEnvelope>,
    publish_lock: Arc<Mutex<()>>,
    writer: Arc<EventWriter>,
}

impl fmt::Debug for EventBus {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let ring_len = self.ring.read().map(|ring| ring.len()).unwrap_or_default();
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
        let publish_lock = Arc::new(Mutex::new(()));
        let writer = Arc::new(EventWriter::spawn(storage.clone(), publish_lock.clone()));
        let flusher: Arc<dyn EventFlusher> = writer.clone();
        storage.register_event_flusher(Arc::downgrade(&flusher));
        drop(flusher);
        Self {
            seq: Arc::new(AtomicU64::new(initial_seq)),
            ring: Arc::new(RwLock::new(VecDeque::new())),
            ring_capacity: ring_capacity.max(1),
            tx,
            publish_lock,
            writer,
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
            self.writer.enqueue(envelope.clone());
        }

        let _ = self.tx.send(envelope.clone());
        envelope
    }

    /// Block until every event enqueued before this call has been persisted.
    ///
    /// This is the graceful-drain hook for shutdown and tests; the hot
    /// [`EventBus::publish`] path never waits for SQLite.
    pub fn flush(&self) -> Result<(), StorageError> {
        self.writer.flush()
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
                dropped_count: oldest_available_seq.saturating_sub(last_event_id.saturating_add(1)),
            };
        };

        if last_event_id.saturating_add(1) < oldest_available_seq {
            return ReplayResult::GapExceeded {
                requested_seq: last_event_id,
                oldest_available_seq,
                latest_seq,
                dropped_count: oldest_available_seq.saturating_sub(last_event_id.saturating_add(1)),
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn flush_persists_queued_events_in_order() {
        let storage = Storage::open_in_memory().expect("open storage");
        let bus = EventBus::new(storage.clone(), 16);
        let first = bus.publish(
            "test_event",
            Some("sess-events".to_string()),
            None,
            json!({"index": 1}),
        );
        let second = bus.publish(
            "test_event",
            Some("sess-events".to_string()),
            None,
            json!({"index": 2}),
        );
        bus.flush().expect("flush queued events");

        let events = storage
            .query_session_events("sess-events", None, None, 10)
            .expect("query persisted events");
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].seq_id, first.seq_id);
        assert_eq!(events[1].seq_id, second.seq_id);
        assert_eq!(events[0].payload["index"], json!(1));
        assert_eq!(events[1].payload["index"], json!(2));
    }

    #[test]
    fn query_barrier_persists_events_without_explicit_flush() {
        let storage = Storage::open_in_memory().expect("open storage");
        let bus = EventBus::new(storage.clone(), 16);
        bus.publish(
            "test_barrier",
            Some("sess-barrier".to_string()),
            None,
            json!({"index": 1}),
        );

        let events = storage
            .query_session_events("sess-barrier", None, None, 10)
            .expect("query persisted events");
        assert_eq!(events.len(), 1);
    }

    #[test]
    fn pool_metrics_stay_out_of_sqlite() {
        let storage = Storage::open_in_memory().expect("open storage");
        let bus = EventBus::new(storage.clone(), 16);
        let envelope = bus.publish(POOL_METRICS_EVENT_TYPE, None, None, json!({"rps": 1}));
        bus.flush().expect("flush queued events");

        let events = storage
            .query_events_after(0, 10)
            .expect("query persisted events");
        assert!(events.iter().all(|event| event.seq_id != envelope.seq_id));
    }
}
