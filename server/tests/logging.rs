#![allow(clippy::unwrap_used)]

use std::{
    io::{BufRead, BufReader, Read},
    process::{Command, Stdio},
    time::Duration,
};

use futures_util::{SinkExt, StreamExt};
use tokio_tungstenite::{connect_async, tungstenite::Message};

/// The most talkative setting must still not record who connected or how to get in.
#[tokio::test]
async fn trace_logging_holds_no_names_codes_or_tokens() {
    let mut server = Command::new(env!("CARGO_BIN_EXE_bridge-server"))
        .env("BRIDGE_BIND", "127.0.0.1:0")
        .env("RUST_LOG", "trace,tungstenite::protocol=trace")
        .env("NO_COLOR", "1")
        .env("BRIDGE_DISCOVERY", "server")
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut output = BufReader::new(server.stdout.take().unwrap());
    let mut log = String::new();
    let address = loop {
        let mut line = String::new();
        assert_ne!(output.read_line(&mut line).unwrap(), 0, "{log}");
        log.push_str(&line);
        if let Some((_, address)) = line.split_once("address=") {
            break address.trim().to_owned();
        }
    };
    let rest = std::thread::spawn(move || {
        let mut rest = String::new();
        output.read_to_string(&mut rest).unwrap();
        rest
    });

    let (mut socket, _) = connect_async(format!("ws://{address}/ws")).await.unwrap();
    let create = r#"{"type":"create","name":"SecretName"}"#;
    socket.send(Message::text(create)).await.unwrap();
    // The server's first ping can come before its answer.
    let welcome = loop {
        if let Message::Text(text) = socket.next().await.unwrap().unwrap() {
            break text;
        }
    };
    let welcome: serde_json::Value = serde_json::from_str(&welcome).unwrap();
    socket.close(None).await.unwrap();

    let announce = r#"{"type":"announce","name":"RadarName","kind":"phone","visible":true}"#;
    let ring = r#"{"type":"ring","to":"nobody","code":"RNGCDE42"}"#;
    let (mut radar, _) = connect_async(format!("ws://{address}/ws")).await.unwrap();
    for message in [announce, ring] {
        radar.send(Message::text(message)).await.unwrap();
        radar.next().await.unwrap().unwrap();
    }
    radar.close(None).await.unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;
    server.kill().unwrap();
    server.wait().unwrap();
    log.push_str(&rest.join().unwrap());

    assert!(log.contains("connected"), "{log}");
    for secret in [
        "SecretName",
        "RadarName",
        "RNGCDE42",
        welcome["resumeToken"].as_str().unwrap(),
        welcome["invite"]["code"].as_str().unwrap(),
    ] {
        assert!(!log.contains(secret), "logged {secret}");
    }
}
