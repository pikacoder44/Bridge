#![allow(clippy::unwrap_used)]

/// The relay is configured outside the code, so a dropped line would otherwise go unnoticed.
#[test]
fn the_relay_keeps_its_guards() {
    let compose =
        std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../compose.yml")).unwrap();
    let ranges = [
        "10.0.0.0",
        "127.0.0.0",
        "169.254.0.0",
        "172.16.0.0",
        "192.168.0.0",
        "198.18.0.0",
        "::1",
        "fc00::",
        "fe80::",
        "::ffff:0.0.0.0",
        "::ffff:0:0:0",
        "64:ff9b::",
        "64:ff9b:1::",
        "2001::",
        "2002::",
    ];
    for range in ranges {
        let rule = format!("--denied-peer-ip={range}");
        assert!(compose.contains(&rule), "missing {rule}");
    }
    for flag in [
        "--no-tcp-relay",
        "--no-multicast-peers",
        "--use-auth-secret",
    ] {
        assert!(compose.contains(flag), "missing {flag}");
    }
}
