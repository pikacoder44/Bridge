#![allow(clippy::unwrap_used)]

use std::time::Duration;

use axum::{
    body::Body,
    http::{Request, StatusCode},
};
use bridge_server::{ClientIpHeader, Config, Discovery, Limit, Rate, app};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::{io::AsyncWriteExt, net::TcpStream, time::sleep};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{Error, Message, client::IntoClientRequest},
};
use tower::ServiceExt;

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

async fn start(config: Config) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}/ws", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app(config)).await.unwrap() });
    url
}

async fn server() -> String {
    start(Config::default()).await
}

async fn open(url: &str) -> Socket {
    connect_async(url).await.unwrap().0
}

/// Opens with one extra header; the HTTP status if refused.
async fn open_with(url: &str, header: &'static str, value: &str) -> Result<Socket, u16> {
    let mut request = url.into_client_request().unwrap();
    request.headers_mut().insert(header, value.parse().unwrap());
    match connect_async(request).await {
        Ok((socket, _)) => Ok(socket),
        Err(Error::Http(response)) => Err(response.status().as_u16()),
        Err(other) => panic!("{other}"),
    }
}

async fn send(socket: &mut Socket, message: Value) {
    socket
        .send(Message::text(message.to_string()))
        .await
        .unwrap();
}

/// Next JSON message, or None once the server closes the socket.
async fn receive(socket: &mut Socket) -> Option<Value> {
    loop {
        let next = tokio::time::timeout(Duration::from_secs(5), socket.next())
            .await
            .expect("server went silent");
        match next {
            Some(Ok(Message::Text(text))) => return Some(serde_json::from_str(&text).unwrap()),
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
            _ => return None,
        }
    }
}

async fn expect(socket: &mut Socket, kind: &str) -> Value {
    let message = receive(socket).await.expect("socket closed");
    assert_eq!(message["type"], kind, "{message}");
    message
}

async fn expect_error(socket: &mut Socket, code: &str) {
    assert_eq!(
        receive(socket).await,
        Some(json!({ "type": "error", "code": code }))
    );
}

/// Asserts that nothing is queued: the next thing to arrive answers a message sent now.
async fn expect_nothing_queued(socket: &mut Socket) {
    send(
        socket,
        json!({ "type": "signal", "to": "nobody", "data": 0 }),
    )
    .await;
    expect_error(socket, "peer-unavailable").await;
}

struct Device {
    socket: Socket,
    welcome: Value,
}

impl Device {
    fn id(&self) -> &str {
        self.welcome["peerId"].as_str().unwrap()
    }
    fn token(&self) -> &str {
        self.welcome["resumeToken"].as_str().unwrap()
    }
    fn code(&self) -> &str {
        self.welcome["invite"]["code"].as_str().unwrap()
    }
}

async fn enter(url: &str, message: Value) -> Device {
    let mut socket = open(url).await;
    send(&mut socket, message).await;
    let welcome = expect(&mut socket, "welcome").await;
    Device { socket, welcome }
}

async fn create(url: &str) -> Device {
    enter(url, json!({ "type": "create", "name": "Host" })).await
}

async fn join(url: &str, code: &str, name: &str) -> Device {
    enter(url, json!({ "type": "join", "code": code, "name": name })).await
}

async fn resume(url: &str, token: &str) -> Device {
    enter(url, json!({ "type": "resume", "resumeToken": token })).await
}

/// Two devices in one session, with the host's join notices consumed.
async fn pair(url: &str) -> (Device, Device) {
    let mut host = create(url).await;
    let guest = join(url, host.code(), "Guest").await;
    expect(&mut host.socket, "peer-joined").await;
    expect(&mut host.socket, "invite").await;
    (host, guest)
}

async fn invite(device: &mut Device) -> String {
    send(&mut device.socket, json!({ "type": "invite" })).await;
    let message = expect(&mut device.socket, "invite").await;
    message["invite"]["code"].as_str().unwrap().to_owned()
}

async fn refused(url: &str, message: Value, code: &str) {
    let mut socket = open(url).await;
    send(&mut socket, message).await;
    expect_error(&mut socket, code).await;
}

fn join_message(code: &str) -> Value {
    json!({ "type": "join", "code": code, "name": "Guest" })
}

#[tokio::test]
async fn health_check() {
    let request = Request::get("/health").body(Body::empty()).unwrap();
    let response = app(Config::default()).oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
}

#[tokio::test]
async fn create_and_join_welcome_each_side() {
    let url = server().await;
    let mut host = create(&url).await;
    assert_eq!(host.welcome["peers"], json!([]));
    assert_eq!(host.welcome["iceServers"], json!([]));
    assert_eq!(host.welcome["invite"]["expiresInSeconds"], 600);
    assert_eq!(host.code().len(), 8);
    assert_eq!(host.token().len(), 32);

    let guest = join(&url, host.code(), "  Phone  ").await;
    assert_eq!(guest.welcome["invite"], Value::Null);
    assert_eq!(
        guest.welcome["peers"],
        json!([{ "id": host.id(), "name": "Host", "online": true }])
    );
    assert_ne!(guest.id(), host.id());
    assert_ne!(guest.token(), host.token());
    assert_eq!(
        expect(&mut host.socket, "peer-joined").await["peer"],
        json!({ "id": guest.id(), "name": "Phone", "online": true })
    );
    assert_eq!(
        expect(&mut host.socket, "invite").await["invite"],
        Value::Null
    );
}

#[tokio::test]
async fn codes_work_once_and_invite_replaces_them() {
    let url = server().await;
    let (mut host, mut guest) = pair(&url).await;
    refused(&url, join_message(host.code()), "not-found").await;

    let first = invite(&mut host).await;
    assert_eq!(
        expect(&mut guest.socket, "invite").await["invite"]["code"],
        first.as_str()
    );
    let second = invite(&mut guest).await;
    expect(&mut host.socket, "invite").await;
    assert_ne!(first, second);
    refused(&url, join_message(&first), "not-found").await;
    let third = join(&url, &second, "Third").await;
    assert_eq!(third.welcome["peers"].as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn six_members_at_most_and_the_code_survives() {
    let url = server().await;
    let mut host = create(&url).await;
    let mut others = vec![];
    let mut code = host.code().to_owned();
    for _ in 0..5 {
        others.push(join(&url, &code, "Guest").await);
        expect(&mut host.socket, "peer-joined").await;
        expect(&mut host.socket, "invite").await;
        code = invite(&mut host).await;
    }
    refused(&url, join_message(&code), "session-full").await;
    // The socket stays open and the code still admits a member once there is room.
    let mut seventh = open(&url).await;
    send(&mut seventh, join_message(&code)).await;
    expect_error(&mut seventh, "session-full").await;
    send(&mut others[0].socket, json!({ "type": "leave" })).await;
    expect(&mut host.socket, "peer-left").await;
    send(&mut seventh, join_message(&code)).await;
    expect(&mut seventh, "welcome").await;
}

#[tokio::test]
async fn signals_reach_only_the_named_member() {
    let url = server().await;
    let (mut host, mut guest) = pair(&url).await;
    let code = invite(&mut host).await;
    expect(&mut guest.socket, "invite").await;
    let mut third = join(&url, &code, "Third").await;
    for device in [&mut host, &mut guest] {
        expect(&mut device.socket, "peer-joined").await;
        expect(&mut device.socket, "invite").await;
    }

    let data = json!({ "conn": "c1", "description": { "type": "offer", "sdp": "v=0" } });
    send(
        &mut host.socket,
        // A forged "from" is ignored.
        json!({ "type": "signal", "to": guest.id(), "from": third.id(), "data": data }),
    )
    .await;
    assert_eq!(
        expect(&mut guest.socket, "signal").await,
        json!({ "type": "signal", "from": host.id(), "data": data })
    );
    expect_nothing_queued(&mut third.socket).await;

    // Not to yourself, and the socket stays open.
    let own = host.id().to_owned();
    send(
        &mut host.socket,
        json!({ "type": "signal", "to": own, "data": 1 }),
    )
    .await;
    expect_error(&mut host.socket, "peer-unavailable").await;
    expect_nothing_queued(&mut host.socket).await;
}

#[tokio::test]
async fn sessions_are_isolated() {
    let url = server().await;
    let (mut a, mut b) = pair(&url).await;
    let (c, _d) = pair(&url).await;
    send(
        &mut a.socket,
        json!({ "type": "signal", "to": c.id(), "data": 1 }),
    )
    .await;
    expect_error(&mut a.socket, "peer-unavailable").await;
    let mut c = c;
    expect_nothing_queued(&mut c.socket).await;
    send(&mut a.socket, json!({ "type": "rename", "name": "New" })).await;
    expect(&mut b.socket, "peer-updated").await;
    expect_nothing_queued(&mut c.socket).await;
}

#[tokio::test]
async fn rename_is_validated_and_shared() {
    let url = server().await;
    let (mut host, mut guest) = pair(&url).await;
    send(
        &mut guest.socket,
        json!({ "type": "rename", "name": " Tablet " }),
    )
    .await;
    assert_eq!(
        expect(&mut host.socket, "peer-updated").await["peer"],
        json!({ "id": guest.id(), "name": "Tablet", "online": true })
    );
    send(
        &mut guest.socket,
        json!({ "type": "rename", "name": "a\u{202e}b" }),
    )
    .await;
    expect_error(&mut guest.socket, "bad-message").await;
    assert_eq!(receive(&mut guest.socket).await, None);
}

#[tokio::test]
async fn leaving_is_final() {
    let url = server().await;
    let (mut host, mut guest) = pair(&url).await;
    let token = guest.token().to_owned();
    send(&mut guest.socket, json!({ "type": "leave" })).await;
    assert_eq!(receive(&mut guest.socket).await, None);
    assert_eq!(
        expect(&mut host.socket, "peer-left").await["peerId"],
        guest.id()
    );
    refused(
        &url,
        json!({ "type": "resume", "resumeToken": token }),
        "resume-failed",
    )
    .await;
}

#[tokio::test]
async fn a_dropped_socket_can_resume_with_a_rotated_token() {
    let url = server().await;
    let (mut host, guest) = pair(&url).await;
    let (old_token, id) = (guest.token().to_owned(), guest.id().to_owned());
    drop(guest);
    assert_eq!(
        expect(&mut host.socket, "peer-updated").await["peer"]["online"],
        false
    );
    send(
        &mut host.socket,
        json!({ "type": "signal", "to": id, "data": 1 }),
    )
    .await;
    expect_error(&mut host.socket, "peer-unavailable").await;

    let back = resume(&url, &old_token).await;
    assert_eq!(back.id(), id);
    assert_ne!(back.token(), old_token);
    assert_eq!(back.welcome["peers"][0]["id"], host.id());
    assert_eq!(
        expect(&mut host.socket, "peer-updated").await["peer"]["online"],
        true
    );
    refused(
        &url,
        json!({ "type": "resume", "resumeToken": old_token }),
        "resume-failed",
    )
    .await;
}

#[tokio::test]
async fn resuming_replaces_an_open_socket() {
    let url = server().await;
    let (mut host, mut guest) = pair(&url).await;
    let mut second = resume(&url, guest.token()).await;
    assert_eq!(receive(&mut guest.socket).await, None);
    assert_eq!(
        expect(&mut host.socket, "peer-updated").await["peer"]["online"],
        true
    );
    // The replaced socket closing does not mark the member offline.
    sleep(Duration::from_millis(50)).await;
    expect_nothing_queued(&mut host.socket).await;
    send(
        &mut host.socket,
        json!({ "type": "signal", "to": second.id(), "data": 1 }),
    )
    .await;
    expect(&mut second.socket, "signal").await;
}

#[tokio::test]
async fn grace_runs_out() {
    let url = start(Config {
        grace: Duration::from_millis(200),
        ..Config::default()
    })
    .await;
    let (mut host, guest) = pair(&url).await;
    let (token, id) = (guest.token().to_owned(), guest.id().to_owned());
    drop(guest);
    expect(&mut host.socket, "peer-updated").await;
    assert_eq!(expect(&mut host.socket, "peer-left").await["peerId"], id);
    refused(
        &url,
        json!({ "type": "resume", "resumeToken": token }),
        "resume-failed",
    )
    .await;
}

#[tokio::test]
async fn an_abandoned_session_and_its_code_disappear() {
    let url = start(Config {
        grace: Duration::from_millis(100),
        ..Config::default()
    })
    .await;
    let host = create(&url).await;
    let code = host.code().to_owned();
    drop(host);
    sleep(Duration::from_millis(400)).await;
    refused(&url, join_message(&code), "not-found").await;
}

#[tokio::test]
async fn an_unjoined_session_expires_with_its_code() {
    let url = start(Config {
        code_ttl: Duration::from_millis(100),
        ..Config::default()
    })
    .await;
    let mut host = create(&url).await;
    expect_error(&mut host.socket, "expired").await;
    assert_eq!(receive(&mut host.socket).await, None);
    refused(&url, join_message(host.code()), "not-found").await;
    refused(
        &url,
        json!({ "type": "resume", "resumeToken": host.token() }),
        "resume-failed",
    )
    .await;
}

#[tokio::test]
async fn a_joined_session_outlives_an_expired_code() {
    let url = start(Config {
        code_ttl: Duration::from_millis(300),
        ..Config::default()
    })
    .await;
    let (mut host, mut guest) = pair(&url).await;
    let code = invite(&mut host).await;
    expect(&mut guest.socket, "invite").await;
    for device in [&mut host, &mut guest] {
        assert_eq!(
            expect(&mut device.socket, "invite").await["invite"],
            Value::Null
        );
        expect_nothing_queued(&mut device.socket).await;
    }
    refused(&url, join_message(&code), "not-found").await;
}

#[tokio::test]
async fn guessing_is_cut_off() {
    let url = server().await;
    for message in [
        join_message("00000000"),
        json!({ "type": "resume", "resumeToken": "0" }),
    ] {
        let mut socket = open(&url).await;
        let code = if message["type"] == "join" {
            "not-found"
        } else {
            "resume-failed"
        };
        for _ in 0..4 {
            send(&mut socket, message.clone()).await;
            expect_error(&mut socket, code).await;
        }
        send(&mut socket, message).await;
        expect_error(&mut socket, "too-many-attempts").await;
        assert_eq!(receive(&mut socket).await, None);
    }
}

#[tokio::test]
async fn bad_input_closes_the_socket() {
    let url = server().await;
    let long = "x".repeat(41);
    for bad in [
        "nonsense".to_owned(),
        r#"{"type":"signal","to":"a","data":1}"#.to_owned(),
        r#"{"type":"invite"}"#.to_owned(),
        r#"{"type":"rename","name":"a"}"#.to_owned(),
        r#"{"type":"leave"}"#.to_owned(),
        r#"{"type":"create"}"#.to_owned(),
        r#"{"type":"create","name":"  "}"#.to_owned(),
        r#"{"type":"join","code":"00000000","name":""}"#.to_owned(),
        format!(r#"{{"type":"create","name":"{long}"}}"#),
    ] {
        let mut socket = open(&url).await;
        socket.send(Message::text(bad)).await.unwrap();
        expect_error(&mut socket, "bad-message").await;
        assert_eq!(receive(&mut socket).await, None);
    }
    // Valid messages in the wrong state.
    let mut host = create(&url).await;
    send(
        &mut host.socket,
        json!({ "type": "create", "name": "Again" }),
    )
    .await;
    expect_error(&mut host.socket, "bad-message").await;
    assert_eq!(receive(&mut host.socket).await, None);

    let mut socket = open(&url).await;
    socket.send(Message::binary(vec![0u8; 4])).await.unwrap();
    expect_error(&mut socket, "bad-message").await;

    let mut socket = open(&url).await;
    let _ = socket.send(Message::text("x".repeat(64 * 1024))).await;
    assert_eq!(receive(&mut socket).await, None);
}

#[tokio::test]
async fn the_message_budget_is_enforced() {
    let url = start(Config {
        messages: Rate {
            burst: 5,
            per_second: 0.0,
        },
        ..Config::default()
    })
    .await;
    let mut host = create(&url).await;
    for _ in 0..4 {
        expect_nothing_queued(&mut host.socket).await;
    }
    send(&mut host.socket, json!({ "type": "invite" })).await;
    expect_error(&mut host.socket, "too-many-attempts").await;
    assert_eq!(receive(&mut host.socket).await, None);
}

#[tokio::test]
async fn sessions_are_limited() {
    let url = start(Config {
        max_sessions: 1,
        ..Config::default()
    })
    .await;
    let _host = create(&url).await;
    refused(
        &url,
        json!({ "type": "create", "name": "Second" }),
        "too-many-attempts",
    )
    .await;
}

fn tiny() -> Limit {
    let rate = Rate {
        burst: 2,
        per_second: 0.0,
    };
    Limit {
        client: rate,
        global: rate,
    }
}

#[tokio::test]
async fn create_and_join_are_rate_limited_but_resume_is_not() {
    let url = start(Config {
        attempts: tiny(),
        ..Config::default()
    })
    .await;
    let (host, _guest) = pair(&url).await;
    refused(&url, join_message("00000000"), "too-many-attempts").await;
    resume(&url, host.token()).await;
}

#[tokio::test]
async fn upgrades_are_limited_globally_and_the_header_ignored_without_trust() {
    let url = start(Config {
        upgrades: tiny(),
        ..Config::default()
    })
    .await;
    let _a = open_with(&url, "x-forwarded-for", "1.1.1.1").await.unwrap();
    let _b = open_with(&url, "x-forwarded-for", "2.2.2.2").await.unwrap();
    assert_eq!(
        open_with(&url, "x-forwarded-for", "3.3.3.3")
            .await
            .unwrap_err(),
        429
    );
}

#[tokio::test]
async fn behind_a_trusted_proxy_each_client_has_its_own_limit() {
    let url = start(Config {
        trust_proxy: true,
        upgrades: tiny(),
        ..Config::default()
    })
    .await;
    let from = |value| open_with(&url, "x-forwarded-for", value);
    let _a = from("1.1.1.1").await.unwrap();
    let _b = from("9.9.9.9, 1.1.1.1").await.unwrap();
    assert_eq!(from("8.8.8.8, 1.1.1.1").await.unwrap_err(), 429);
    from("2.2.2.2").await.unwrap();
}

#[tokio::test]
async fn unknown_origins_and_excess_connections_are_refused() {
    let url = start(Config {
        max_connections: 1,
        ..Config::default()
    })
    .await;
    assert_eq!(
        open_with(&url, "origin", "https://evil.example")
            .await
            .unwrap_err(),
        403
    );
    let _held = open_with(&url, "origin", "http://localhost:3000")
        .await
        .unwrap();
    assert_eq!(
        open_with(&url, "origin", "http://localhost:3000")
            .await
            .unwrap_err(),
        503
    );
}

#[tokio::test]
async fn silent_sockets_are_dropped() {
    let url = start(Config {
        ping_every: Duration::from_millis(50),
        silent_after: Duration::from_millis(200),
        ..Config::default()
    })
    .await;
    let mut host = create(&url).await;
    // Never polled again, so it answers no ping.
    let _silent = join(&url, host.code(), "Guest").await;
    expect(&mut host.socket, "peer-joined").await;
    expect(&mut host.socket, "invite").await;
    // Reading the host answers its own pings.
    assert_eq!(
        expect(&mut host.socket, "peer-updated").await["peer"]["online"],
        false
    );
}

#[tokio::test]
async fn sockets_that_never_enter_are_closed() {
    let url = start(Config {
        enter_within: Duration::from_millis(100),
        ..Config::default()
    })
    .await;
    let mut idle = open(&url).await;
    let mut host = create(&url).await;
    assert_eq!(receive(&mut idle).await, None);
    expect_nothing_queued(&mut host.socket).await;
}

#[tokio::test]
async fn an_unjoined_session_gets_only_a_short_grace() {
    let url = start(Config {
        unjoined_grace: Duration::from_millis(300),
        ..Config::default()
    })
    .await;
    // A reload resumes in time.
    let host = create(&url).await;
    let token = host.token().to_owned();
    drop(host);
    sleep(Duration::from_millis(50)).await;
    let host = resume(&url, &token).await;
    let (token, code) = (host.token().to_owned(), host.code().to_owned());
    drop(host);
    sleep(Duration::from_millis(700)).await;
    refused(&url, join_message(&code), "not-found").await;
    refused(
        &url,
        json!({ "type": "resume", "resumeToken": token }),
        "resume-failed",
    )
    .await;
}

#[tokio::test]
async fn joining_gives_an_offline_first_device_the_full_grace() {
    let url = start(Config {
        unjoined_grace: Duration::from_millis(300),
        ..Config::default()
    })
    .await;
    let host = create(&url).await;
    let (token, code) = (host.token().to_owned(), host.code().to_owned());
    drop(host);
    sleep(Duration::from_millis(50)).await;
    let _guest = join(&url, &code, "Guest").await;
    sleep(Duration::from_millis(700)).await;
    resume(&url, &token).await;
}

#[tokio::test]
async fn renewing_codes_cannot_keep_an_unjoined_session_forever() {
    let url = start(Config {
        unjoined_lifetime: Duration::from_millis(600),
        ..Config::default()
    })
    .await;
    let mut host = create(&url).await;
    for _ in 0..3 {
        sleep(Duration::from_millis(100)).await;
        invite(&mut host).await;
    }
    expect_error(&mut host.socket, "expired").await;
    assert_eq!(receive(&mut host.socket).await, None);
}

#[tokio::test]
async fn a_joined_session_has_no_lifetime() {
    let url = start(Config {
        unjoined_lifetime: Duration::from_millis(200),
        ..Config::default()
    })
    .await;
    let (mut host, mut guest) = pair(&url).await;
    sleep(Duration::from_millis(500)).await;
    let code = invite(&mut host).await;
    expect(&mut guest.socket, "invite").await;
    join(&url, &code, "Third").await;
}

#[tokio::test]
async fn new_codes_are_rate_limited() {
    let url = start(Config {
        invites: Rate {
            burst: 1,
            per_second: 0.0,
        },
        ..Config::default()
    })
    .await;
    let (mut host, mut guest) = pair(&url).await;
    let code = invite(&mut host).await;
    expect(&mut guest.socket, "invite").await;
    // The same code comes back, to the one who asked only.
    assert_eq!(invite(&mut guest).await, code);
    expect_nothing_queued(&mut host.socket).await;
}

#[tokio::test]
async fn sockets_per_client_are_limited() {
    let url = start(Config {
        trust_proxy: true,
        max_connections_per_client: 2,
        ..Config::default()
    })
    .await;
    let from = |value| open_with(&url, "x-forwarded-for", value);
    let mut first = from("1.1.1.1").await.unwrap();
    let _second = from("1.1.1.1").await.unwrap();
    assert_eq!(from("1.1.1.1").await.unwrap_err(), 429);
    from("2.2.2.2").await.unwrap();
    first.close(None).await.unwrap();
    while first.next().await.is_some() {}
    sleep(Duration::from_millis(100)).await;
    from("1.1.1.1").await.unwrap();
}

// Radar (docs/DISCOVERY_AND_TRUST.md)

fn radar() -> Config {
    Config {
        discovery: Discovery::Server,
        ..Config::default()
    }
}

const CODE: &str = "ABCD2345";

struct Seen {
    socket: Socket,
    /// The others on the radar, from the latest list.
    devices: Value,
}

fn announcement(name: &str, visible: bool) -> Value {
    json!({ "type": "announce", "name": name, "kind": "phone", "visible": visible })
}

async fn appear_on(mut socket: Socket, name: &str, visible: bool) -> Seen {
    send(&mut socket, announcement(name, visible)).await;
    let devices = expect(&mut socket, "present").await["devices"].clone();
    Seen { socket, devices }
}

async fn appear(url: &str, name: &str, visible: bool) -> Seen {
    appear_on(open(url).await, name, visible).await
}

fn names(devices: &Value) -> Vec<&str> {
    let mut names: Vec<_> = devices
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d["name"].as_str().unwrap())
        .collect();
    names.sort_unstable();
    names
}

fn id_of(devices: &Value, name: &str) -> String {
    let devices = devices.as_array().unwrap();
    let device = devices.iter().find(|d| d["name"] == name).unwrap();
    device["id"].as_str().unwrap().to_owned()
}

/// The next list this device receives.
async fn listed(seen: &mut Seen) -> Value {
    seen.devices = expect(&mut seen.socket, "present").await["devices"].clone();
    seen.devices.clone()
}

/// Two visible devices and each other's id.
async fn two(url: &str) -> (Seen, String, Seen, String) {
    let mut a = appear(url, "A", true).await;
    let b = appear(url, "B", true).await;
    let b_id = id_of(&listed(&mut a).await, "B");
    let a_id = id_of(&b.devices, "A");
    (a, a_id, b, b_id)
}

async fn ring(seen: &mut Seen, to: &str) {
    send(
        &mut seen.socket,
        json!({ "type": "ring", "to": to, "code": CODE }),
    )
    .await;
}

async fn result(seen: &mut Seen, to: &str, result: &str) {
    assert_eq!(
        receive(&mut seen.socket).await,
        Some(json!({ "type": "ring-result", "to": to, "result": result }))
    );
}

async fn answer(seen: &mut Seen, from: &str, accept: bool) {
    send(
        &mut seen.socket,
        json!({ "type": "answer-ring", "from": from, "accept": accept }),
    )
    .await;
}

/// Nothing is queued: the next thing to arrive is the list asked for by announcing again.
async fn quiet(seen: &mut Seen, name: &str, visible: bool) {
    send(&mut seen.socket, announcement(name, visible)).await;
    listed(seen).await;
}

#[tokio::test]
async fn visible_devices_are_listed_and_leave_with_their_socket() {
    let url = start(radar()).await;
    let mut watcher = appear(&url, "Watcher", false).await;
    let mut a = appear(&url, "A", true).await;
    assert_eq!(a.devices, json!([]), "invisible devices are not listed");
    let list = listed(&mut watcher).await;
    assert_eq!(names(&list), ["A"]);
    assert_eq!(list[0]["kind"], "phone");
    assert_eq!(list[0]["id"].as_str().unwrap().len(), 32);

    let b = appear(&url, "B", true).await;
    assert_eq!(names(&b.devices), ["A"]);
    assert_eq!(names(&listed(&mut watcher).await), ["A", "B"]);
    assert_eq!(names(&listed(&mut a).await), ["B"]);

    drop(b);
    assert_eq!(names(&listed(&mut watcher).await), ["A"]);
    send(&mut a.socket, announcement("A", false)).await;
    assert_eq!(listed(&mut watcher).await, json!([]));
}

#[tokio::test]
async fn discovery_is_off_by_default_and_apart_from_sessions() {
    let url = server().await;
    refused(&url, announcement("A", true), "discovery-off").await;

    let url = start(radar()).await;
    let mut host = create(&url).await;
    send(&mut host.socket, announcement("A", true)).await;
    expect_error(&mut host.socket, "bad-message").await;
    let mut a = appear(&url, "A", true).await;
    send(&mut a.socket, json!({ "type": "create", "name": "A" })).await;
    expect_error(&mut a.socket, "bad-message").await;
    refused(
        &url,
        json!({ "type": "ring", "to": "x", "code": CODE }),
        "bad-message",
    )
    .await;
    let mut b = appear(&url, "B", true).await;
    send(
        &mut b.socket,
        json!({ "type": "ring", "to": "x", "code": "not a code" }),
    )
    .await;
    expect_error(&mut b.socket, "bad-message").await;
}

#[tokio::test]
async fn a_presence_socket_outlives_the_entry_deadline() {
    let url = start(Config {
        enter_within: Duration::from_millis(100),
        ..radar()
    })
    .await;
    let mut a = appear(&url, "A", true).await;
    sleep(Duration::from_millis(300)).await;
    quiet(&mut a, "A", true).await;
}

#[tokio::test]
async fn networks_cannot_see_or_ring_each_other() {
    let url = start(Config {
        discovery: Discovery::Network,
        trust_proxy: true,
        ..Config::default()
    })
    .await;
    let from = async |address: &'static str, name: &str| {
        let socket = open_with(&url, "x-forwarded-for", address).await.unwrap();
        appear_on(socket, name, true).await
    };
    let mut home = from("203.0.113.1", "Home").await;
    let mut other = from("203.0.113.2", "Other").await;
    assert_eq!(other.devices, json!([]));
    let near = from("203.0.113.1", "Near").await;
    assert_eq!(names(&near.devices), ["Home"]);
    assert_eq!(names(&listed(&mut home).await), ["Near"]);

    let lan = from("192.168.1.5", "Lan").await;
    assert_eq!(lan.devices, json!([]));
    assert_eq!(names(&from("10.0.0.9", "Lan2").await.devices), ["Lan"]);

    // An id from elsewhere is answered exactly as one that does not exist.
    let id = id_of(&near.devices, "Home");
    for target in [id.as_str(), "0000"] {
        ring(&mut other, target).await;
        result(&mut other, target, "gone").await;
    }
    quiet(&mut home, "Home", true).await;

    // No address, no neighbours.
    refused(&url, announcement("A", true), "discovery-off").await;
}

#[tokio::test]
async fn network_discovery_without_a_trusted_proxy_does_not_start() {
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_bridge-server"))
        .env("BRIDGE_BIND", "127.0.0.1:0")
        .env("BRIDGE_DISCOVERY", "network")
        .env("BRIDGE_TRUST_PROXY", "false")
        .output()
        .unwrap();
    assert!(!output.status.success());
}

#[tokio::test]
async fn an_invitation_is_delivered_and_answered() {
    let url = start(radar()).await;
    let (mut a, a_id, mut b, b_id) = two(&url).await;
    ring(&mut a, &b_id).await;
    result(&mut a, &b_id, "delivered").await;
    assert_eq!(
        receive(&mut b.socket).await,
        Some(json!({
            "type": "ringing",
            "from": { "id": a_id, "name": "A", "kind": "phone" },
            "code": CODE,
        }))
    );

    // A duplicate, someone else, and a second outgoing invitation.
    ring(&mut a, &b_id).await;
    result(&mut a, &b_id, "busy").await;
    let mut c = appear(&url, "C", true).await;
    let c_id = id_of(&listed(&mut a).await, "C");
    listed(&mut b).await;
    ring(&mut c, &b_id).await;
    result(&mut c, &b_id, "busy").await;
    ring(&mut a, &c_id).await;
    result(&mut a, &c_id, "limited").await;

    // Only the invited device can answer.
    answer(&mut c, &a_id, true).await;
    assert_eq!(expect(&mut c.socket, "ring-ended").await["from"], a_id);
    answer(&mut b, &a_id, true).await;
    result(&mut a, &b_id, "accepted").await;
    answer(&mut b, &a_id, true).await;
    expect(&mut b.socket, "ring-ended").await;
}

#[tokio::test]
async fn a_decline_quiets_the_pair() {
    let url = start(Config {
        decline_cooldown: Duration::from_millis(300),
        ..radar()
    })
    .await;
    let (mut a, a_id, mut b, b_id) = two(&url).await;
    ring(&mut a, &b_id).await;
    result(&mut a, &b_id, "delivered").await;
    expect(&mut b.socket, "ringing").await;
    answer(&mut b, &a_id, false).await;
    result(&mut a, &b_id, "declined").await;
    ring(&mut a, &b_id).await;
    result(&mut a, &b_id, "limited").await;
    ring(&mut b, &a_id).await;
    result(&mut b, &a_id, "limited").await;
    sleep(Duration::from_millis(500)).await;
    ring(&mut a, &b_id).await;
    result(&mut a, &b_id, "delivered").await;
}

#[tokio::test]
async fn reconnecting_does_not_undo_a_decline() {
    let url = start(Config {
        trust_proxy: true,
        ..radar()
    })
    .await;
    let from = |address| open_with(&url, "x-forwarded-for", address);
    let mut b = appear_on(from("1.1.1.1").await.unwrap(), "B", true).await;
    let mut a = appear_on(from("2.2.2.2").await.unwrap(), "A", true).await;
    let (b_id, a_id) = (id_of(&a.devices, "B"), id_of(&listed(&mut b).await, "A"));
    ring(&mut a, &b_id).await;
    result(&mut a, &b_id, "delivered").await;
    expect(&mut b.socket, "ringing").await;
    answer(&mut b, &a_id, false).await;
    result(&mut a, &b_id, "declined").await;
    drop(a);
    let mut again = appear_on(from("2.2.2.2").await.unwrap(), "A", true).await;
    ring(&mut again, &b_id).await;
    result(&mut again, &b_id, "limited").await;
}

#[tokio::test]
async fn a_socket_cannot_flood_its_scope_with_changes() {
    let url = start(radar()).await;
    let mut a = appear(&url, "A", true).await;
    for turn in 0..10 {
        send(&mut a.socket, announcement(&format!("A{turn}"), true)).await;
        listed(&mut a).await;
    }
    send(&mut a.socket, announcement("A", true)).await;
    expect_error(&mut a.socket, "too-many-attempts").await;
}

#[tokio::test]
async fn invitations_end_with_the_inviter_the_invited_or_time() {
    let url = start(Config {
        ring_ttl: Duration::from_millis(300),
        ..radar()
    })
    .await;
    let (mut a, a_id, mut b, b_id) = two(&url).await;
    ring(&mut a, &b_id).await;
    result(&mut a, &b_id, "delivered").await;
    expect(&mut b.socket, "ringing").await;
    assert_eq!(expect(&mut b.socket, "ring-ended").await["from"], a_id);

    ring(&mut a, &b_id).await;
    result(&mut a, &b_id, "delivered").await;
    expect(&mut b.socket, "ringing").await;
    drop(a);
    assert_eq!(expect(&mut b.socket, "ring-ended").await["from"], a_id);
    listed(&mut b).await;

    let mut c = appear(&url, "C", false).await;
    ring(&mut c, &b_id).await;
    result(&mut c, &b_id, "delivered").await;
    drop(b);
    result(&mut c, &b_id, "gone").await;
}

#[tokio::test]
async fn invitations_are_rate_limited_even_across_reconnects() {
    let url = start(Config {
        rings: Rate {
            burst: 1,
            per_second: 0.0,
        },
        ring_attempts: tiny(),
        ..radar()
    })
    .await;
    let mut a = appear(&url, "A", true).await;
    for (target, outcome) in [("x", "gone"), ("y", "limited")] {
        ring(&mut a, target).await;
        result(&mut a, target, outcome).await;
    }
    // The address has used its two; a new socket does not help.
    let mut again = appear(&url, "A", false).await;
    ring(&mut again, "x").await;
    result(&mut again, "x", "limited").await;
}

#[tokio::test]
async fn one_scope_lists_at_most_fifty() {
    let url = start(radar()).await;
    let mut held = vec![];
    for i in 0..50 {
        held.push(appear(&url, &format!("D{i}"), true).await);
    }
    refused(&url, announcement("One more", true), "too-many-attempts").await;
    let mut watcher = appear(&url, "Watcher", false).await;
    assert_eq!(watcher.devices.as_array().unwrap().len(), 50);
    send(&mut watcher.socket, announcement("Watcher", true)).await;
    expect_error(&mut watcher.socket, "too-many-attempts").await;
}

/// Behind a proxy that names visitors in `client_ip_header`, each allowed two sessions.
fn proxied(client_ip_header: ClientIpHeader) -> Config {
    Config {
        trust_proxy: true,
        client_ip_header,
        max_sessions_per_client: 2,
        ..Config::default()
    }
}

/// Asks for a session as a request carrying `header`; the socket and the server's answer.
async fn create_as(url: &str, header: &'static str, value: &str) -> (Socket, Value) {
    create_on(open_with(url, header, value).await.unwrap()).await
}

async fn create_on(mut socket: Socket) -> (Socket, Value) {
    send(&mut socket, json!({ "type": "create", "name": "Host" })).await;
    let reply = receive(&mut socket).await.expect("socket closed");
    (socket, reply)
}

#[tokio::test]
async fn one_visitor_cannot_use_up_anothers_sessions() {
    let url = start(Config {
        max_sessions: 3,
        ..proxied(ClientIpHeader::CfConnectingIp)
    })
    .await;
    let ip = "cf-connecting-ip";
    let (mut first, one) = create_as(&url, ip, "1.1.1.1").await;
    let (second, two) = create_as(&url, ip, "1.1.1.1").await;
    assert_eq!(
        (&one["type"], &two["type"]),
        (&json!("welcome"), &json!("welcome"))
    );
    let (_, refused) = create_as(&url, ip, "1.1.1.1").await;
    assert_eq!(refused["code"], "too-many-attempts");
    // The table has three places: the first visitor could not take the last one.
    let (_other, welcome) = create_as(&url, ip, "2.2.2.2").await;
    assert_eq!(welcome["type"], "welcome");

    // Dropping the socket keeps the session for its grace period, so it still counts.
    drop(second);
    sleep(Duration::from_millis(100)).await;
    let (_, refused) = create_as(&url, ip, "1.1.1.1").await;
    assert_eq!(refused["code"], "too-many-attempts");

    // Leaving gives the place back.
    send(&mut first, json!({ "type": "leave" })).await;
    assert_eq!(receive(&mut first).await, None);
    let (_socket, welcome) = create_as(&url, ip, "1.1.1.1").await;
    assert_eq!(welcome["type"], "welcome");
}

#[tokio::test]
async fn forged_forwarded_entries_buy_no_extra_sessions() {
    let url = start(proxied(ClientIpHeader::XForwardedFor)).await;
    let header = "x-forwarded-for";
    let _one = create_as(&url, header, "7.7.7.1, 1.1.1.1").await;
    let _two = create_as(&url, header, "7.7.7.2, 10.0.0.1, 1.1.1.1").await;
    let (_, refused) = create_as(&url, header, "7.7.7.3, 1.1.1.1").await;
    assert_eq!(refused["code"], "too-many-attempts");
    // Claiming to be someone in front of the real address costs them nothing.
    let (_socket, welcome) = create_as(&url, header, "1.1.1.1, 2.2.2.2").await;
    assert_eq!(welcome["type"], "welcome");
}

#[tokio::test]
async fn without_a_trusted_proxy_no_header_names_a_visitor() {
    let url = start(Config {
        trust_proxy: false,
        attempts: Limit {
            client: Rate {
                burst: 100,
                per_second: 0.0,
            },
            global: Rate {
                burst: 3,
                per_second: 0.0,
            },
        },
        ..proxied(ClientIpHeader::CfConnectingIp)
    })
    .await;
    let mut held = vec![];
    // More than one visitor's allowance: a cap here would be one cap for everybody together.
    for _ in 0..3 {
        let (socket, welcome) = create_as(&url, "cf-connecting-ip", "1.1.1.1").await;
        assert_eq!(welcome["type"], "welcome");
        held.push(socket);
    }
    // Claiming to be someone new does not leave the shared limit.
    for header in ["cf-connecting-ip", "x-forwarded-for"] {
        let (_, refused) = create_as(&url, header, "2.2.2.2").await;
        assert_eq!(refused["code"], "too-many-attempts");
    }
}

#[tokio::test]
async fn unverifiable_visitors_share_one_allowance_behind_a_trusted_proxy() {
    for (trusted, other, bad) in [
        (
            ClientIpHeader::CfConnectingIp,
            "x-forwarded-for",
            ["unknown", "", "1.1.1.1, 2.2.2.2", "1.1.1.1:80"],
        ),
        (
            ClientIpHeader::XForwardedFor,
            "cf-connecting-ip",
            ["unknown", "", "1.1.1.1,", "1.1.1.1:80"],
        ),
    ] {
        let name = match trusted {
            ClientIpHeader::CfConnectingIp => "cf-connecting-ip",
            ClientIpHeader::XForwardedFor => "x-forwarded-for",
        };
        let url = start(proxied(trusted)).await;
        // Missing, and named by a header that is not the trusted one.
        let (_one, first) = create_on(open(&url).await).await;
        let (_two, second) = create_as(&url, other, "3.3.3.3").await;
        assert_eq!(
            (&first["type"], &second["type"]),
            (&json!("welcome"), &json!("welcome"))
        );
        for value in bad {
            let (_, refused) = create_as(&url, name, value).await;
            assert_eq!(refused["code"], "too-many-attempts", "{name}: {value:?}");
        }
        // Two values, where the header must have one.
        if trusted == ClientIpHeader::CfConnectingIp {
            let mut request = url.as_str().into_client_request().unwrap();
            for value in ["4.4.4.4", "5.5.5.5"] {
                request
                    .headers_mut()
                    .append("cf-connecting-ip", value.parse().unwrap());
            }
            let (_, refused) = create_on(connect_async(request).await.unwrap().0).await;
            assert_eq!(refused["code"], "too-many-attempts");
        }
        // Verified visitors are untouched by any of that.
        let (_socket, welcome) = create_as(&url, name, "1.1.1.1").await;
        assert_eq!(welcome["type"], "welcome");
    }
}

#[tokio::test]
async fn unverifiable_visitors_share_one_visitors_sockets_and_rate() {
    let url = start(Config {
        max_connections_per_client: 2,
        ..proxied(ClientIpHeader::CfConnectingIp)
    })
    .await;
    let _one = open(&url).await;
    let _two = open(&url).await;
    let ip = "cf-connecting-ip";
    assert_eq!(open_with(&url, ip, "nonsense").await.unwrap_err(), 429);
    open_with(&url, ip, "1.1.1.1").await.unwrap();

    let url = start(Config {
        upgrades: Limit {
            global: Rate {
                burst: 100,
                per_second: 0.0,
            },
            ..tiny()
        },
        ..proxied(ClientIpHeader::CfConnectingIp)
    })
    .await;
    open(&url).await;
    open(&url).await;
    assert_eq!(open_with(&url, ip, "nonsense").await.unwrap_err(), 429);
    open_with(&url, ip, "1.1.1.1").await.unwrap();
}

/// The shipped limits: M1 in docs/SECURITY.md.
#[tokio::test]
async fn a_visitor_with_twenty_sessions_leaves_the_others_theirs() {
    let url = start(Config {
        trust_proxy: true,
        client_ip_header: ClientIpHeader::CfConnectingIp,
        unjoined_grace: Duration::from_millis(200),
        ..Config::default()
    })
    .await;
    let ip = "cf-connecting-ip";
    let mut held = vec![];
    for visitor in ["1.1.1.1", "2.2.2.2", "2001:db8:0:1::1"] {
        for _ in 0..20 {
            let (socket, welcome) = create_as(&url, ip, visitor).await;
            assert_eq!(welcome["type"], "welcome", "{visitor}");
            held.push(socket);
        }
        let (_, refused) = create_as(&url, ip, visitor).await;
        assert_eq!(refused["code"], "too-many-attempts", "{visitor}");
    }
    // The same household, by another address of its IPv6 network.
    let (_, refused) = create_as(&url, ip, "2001:db8:0:1::2").await;
    assert_eq!(refused["code"], "too-many-attempts");

    // The first visitor's sockets vanish without a word; after the grace period all is given back.
    held.drain(..20);
    sleep(Duration::from_millis(1500)).await;
    let (_socket, welcome) = create_as(&url, ip, "1.1.1.1").await;
    assert_eq!(welcome["type"], "welcome");
    let (_, refused) = create_as(&url, ip, "2.2.2.2").await;
    assert_eq!(refused["code"], "too-many-attempts");
}

#[tokio::test]
async fn many_visitors_together_still_meet_the_servers_limits() {
    let url = start(Config {
        max_sessions: 10,
        ..proxied(ClientIpHeader::CfConnectingIp)
    })
    .await;
    let ip = "cf-connecting-ip";
    let mut held = vec![];
    for visitor in 0..10 {
        let (socket, welcome) = create_as(&url, ip, &format!("1.1.1.{visitor}")).await;
        assert_eq!(welcome["type"], "welcome");
        held.push(socket);
    }
    let (_, refused) = create_as(&url, ip, "2.2.2.2").await;
    assert_eq!(refused["code"], "too-many-attempts");

    let url = start(Config {
        max_connections: 2,
        ..proxied(ClientIpHeader::CfConnectingIp)
    })
    .await;
    let _one = open_with(&url, ip, "1.1.1.1").await.unwrap();
    let _two = open_with(&url, ip, "2.2.2.2").await.unwrap();
    assert_eq!(open_with(&url, ip, "3.3.3.3").await.unwrap_err(), 503);
}

#[tokio::test]
async fn failed_and_abandoned_handshakes_hold_nothing() {
    let url = start(Config {
        max_connections: 2,
        max_connections_per_client: 2,
        ..proxied(ClientIpHeader::CfConnectingIp)
    })
    .await;
    let address = url
        .trim_start_matches("ws://")
        .trim_end_matches("/ws")
        .to_owned();
    for turn in 0..20 {
        // Gone right after asking, or never a valid handshake at all.
        let version = if turn % 2 == 0 { 13 } else { 1 };
        let mut stream = TcpStream::connect(&address).await.unwrap();
        let request = format!(
            "GET /ws HTTP/1.1\r\nHost: {address}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\
             Sec-WebSocket-Version: {version}\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\
             CF-Connecting-IP: 1.1.1.1\r\n\r\n"
        );
        stream.write_all(request.as_bytes()).await.unwrap();
        drop(stream);
    }
    // Refused sockets give back what they took, too.
    let ip = "cf-connecting-ip";
    sleep(Duration::from_millis(300)).await;
    let _one = open_with(&url, ip, "1.1.1.1").await.unwrap();
    let two = open_with(&url, ip, "1.1.1.1").await.unwrap();
    for _ in 0..5 {
        assert_eq!(open_with(&url, ip, "1.1.1.1").await.unwrap_err(), 429);
        assert_eq!(open_with(&url, ip, "2.2.2.2").await.unwrap_err(), 503);
    }
    drop(two);
    sleep(Duration::from_millis(300)).await;
    open_with(&url, ip, "2.2.2.2").await.unwrap();
}
