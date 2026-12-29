//! Bridge signalling server: introduces browsers to each other, then gets out of the way.
//! File contents, names and shared text never pass through this process.

mod codes;
mod config;
mod errors;
mod limits;
mod protocol;
mod socket;
mod state;

use std::sync::{
    Arc, Mutex, MutexGuard, PoisonError,
    atomic::{AtomicU64, Ordering},
};

use axum::{Json, Router, routing::get};
use serde_json::{Value, json};
use tokio::{sync::Semaphore, time::interval};
use tower_http::trace::TraceLayer;

pub use config::Config;
pub use limits::{Limit, Rate};

use crate::{
    limits::{Limiter, Open},
    state::Registry,
};

#[derive(Clone)]
pub(crate) struct AppState {
    config: Arc<Config>,
    registry: Arc<Mutex<Registry>>,
    connections: Arc<Semaphore>,
    upgrades: Arc<Limiter>,
    attempts: Arc<Limiter>,
    open: Open,
    next_connection: Arc<AtomicU64>,
}

impl AppState {
    fn new(config: Config) -> Self {
        let config = Arc::new(config);
        Self {
            registry: Arc::new(Mutex::new(Registry::new(config.clone()))),
            connections: Arc::new(Semaphore::new(config.max_connections)),
            upgrades: Arc::new(Limiter::new(config.upgrades)),
            attempts: Arc::new(Limiter::new(config.attempts)),
            open: Open::default(),
            next_connection: Arc::default(),
            config,
        }
    }

    fn registry(&self) -> MutexGuard<'_, Registry> {
        self.registry.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn next_connection(&self) -> u64 {
        self.next_connection.fetch_add(1, Ordering::Relaxed)
    }
}

/// Builds the server. Must be called inside a Tokio runtime, which runs the expiry task.
pub fn app(config: Config) -> Router {
    let state = AppState::new(config);
    let mut every = interval(state::sweep_every(&state.config));
    let registry = Arc::downgrade(&state.registry);
    let limiters = [state.upgrades.clone(), state.attempts.clone()];
    tokio::spawn(async move {
        // Ends when the router, and with it the registry, is dropped.
        loop {
            every.tick().await;
            let Some(registry) = registry.upgrade() else {
                return;
            };
            registry
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .sweep();
            limiters.iter().for_each(|limiter| limiter.sweep());
        }
    });
    Router::new()
        .route("/health", get(health))
        .route("/ws", get(socket::upgrade))
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

async fn health() -> Json<Value> {
    Json(json!({ "status": "ok" }))
}
