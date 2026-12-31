use bridge_server::{Config, app};
use tracing::Level;
use tracing_subscriber::{
    EnvFilter, filter::filter_fn, layer::SubscriberExt, util::SubscriberInitExt,
};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .finish()
        // These log whole frames and handshakes (names, codes, tokens, addresses) below `info`.
        // A filter of its own, so that no RUST_LOG value can turn that on.
        .with(filter_fn(|event| {
            *event.level() <= Level::INFO
                || !["tungstenite", "tokio_tungstenite", "axum::serve"]
                    .iter()
                    .any(|target| event.target().starts_with(target))
        }))
        .init();

    let config = Config::from_env()?;
    if !config.trust_proxy && !config.bind.ip().is_loopback() {
        tracing::warn!(
            "BRIDGE_TRUST_PROXY is off: visitors cannot be told apart, so one of them can use up \
             the limits all of them share (docs/SECURITY.md, M1)"
        );
    }
    let listener = tokio::net::TcpListener::bind(config.bind).await?;
    tracing::info!(address = %listener.local_addr()?, "listening");
    axum::serve(listener, app(config))
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await?;
    Ok(())
}
