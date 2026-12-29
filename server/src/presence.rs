//! The radar (docs/DISCOVERY_AND_TRUST.md): who is around, and invitations between them. Kept in
//! memory, apart from the sessions, and like them never held across an await. Nothing here is
//! logged: names, codes and addresses pass through.

use std::{collections::HashMap, net::IpAddr, sync::Arc};

use tokio::{sync::mpsc, time::Instant};

use crate::{
    Config, Discovery, codes,
    errors::ErrorCode,
    limits::{Bucket, Rate},
    protocol::{DeviceKind, RadarDevice, RingResult, ServerMessage},
};

const MAX_VISIBLE: usize = 50;
/// Sockets in one scope, listed or not: every change is sent to all of them.
const MAX_PER_SCOPE: usize = 200;
/// Declined pairs remembered at once.
const MAX_DECLINED: usize = 10_000;
/// Changes of name or visibility one socket may send round to its whole scope.
const CHANGES: Rate = Rate {
    burst: 10,
    per_second: 0.2,
};

type Sender = mpsc::Sender<ServerMessage>;

/// Who can see whom. `None` is the one group of a whole server, or of all private addresses.
pub type Scope = Option<IpAddr>;

/// The scope of a client; `None` if it may not take part.
pub fn scope_of(discovery: Discovery, client: Option<IpAddr>) -> Option<Scope> {
    match discovery {
        Discovery::Off => None,
        Discovery::Server => Some(None),
        // Without an address there is no telling who this is near, so it is near nobody.
        Discovery::Network => client.map(|address| (!is_private(address)).then_some(address)),
    }
}

fn is_private(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(v4) => v4.is_private() || v4.is_loopback() || v4.is_link_local(),
        IpAddr::V6(v6) => {
            // `::` is what remains of `::1` once grouped by /64.
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_unique_local()
                || v6.is_unicast_link_local()
        }
    }
}

struct Device {
    scope: Scope,
    name: String,
    kind: DeviceKind,
    visible: bool,
    sender: Sender,
    rings: Bucket,
    changes: Bucket,
    /// Known only behind a trusted proxy.
    address: Option<IpAddr>,
    /// The invitation waiting for this device's answer.
    ringing: Option<Ring>,
}

/// Who may not invite whom for a while. The address too, so that reconnecting does not undo it.
struct Declined {
    from: String,
    address: Option<IpAddr>,
    by: String,
    until: Instant,
}

struct Ring {
    from: String,
    until: Instant,
}

impl Device {
    fn send(&self, message: ServerMessage) {
        // A full queue means the socket has stopped reading; its write timeout ends it.
        let _ = self.sender.try_send(message);
    }

    fn info(&self, id: &str) -> RadarDevice {
        RadarDevice {
            id: id.to_owned(),
            name: self.name.clone(),
            kind: self.kind,
        }
    }
}

pub struct Presence {
    config: Arc<Config>,
    devices: HashMap<String, Device>,
    /// Pairs that may not invite each other until then.
    declined: Vec<Declined>,
}

impl Presence {
    pub fn new(config: Arc<Config>) -> Self {
        Self {
            config,
            devices: HashMap::new(),
            declined: Vec::new(),
        }
    }

    /// Puts a new socket on the radar and returns its id.
    pub fn enter(
        &mut self,
        scope: Scope,
        name: String,
        kind: DeviceKind,
        visible: bool,
        sender: Sender,
        address: Option<IpAddr>,
    ) -> Result<String, ErrorCode> {
        // Presence sockets are long-lived, so they may not take every connection.
        let near = self.devices.values().filter(|d| d.scope == scope).count();
        if self.devices.len() >= self.config.max_connections / 2
            || near >= MAX_PER_SCOPE
            || (visible && self.visible(scope) >= MAX_VISIBLE)
        {
            return Err(ErrorCode::TooManyAttempts);
        }
        let id = codes::random_id();
        self.devices.insert(
            id.clone(),
            Device {
                scope,
                name,
                kind,
                visible,
                sender,
                rings: Bucket::full(self.config.rings),
                changes: Bucket::full(CHANGES),
                address,
                ringing: None,
            },
        );
        if visible {
            self.publish(scope);
        } else {
            self.tell(&id);
        }
        Ok(id)
    }

    pub fn update(
        &mut self,
        id: &str,
        name: String,
        kind: DeviceKind,
        visible: bool,
    ) -> Result<(), ErrorCode> {
        let Some(device) = self.devices.get(id) else {
            return Ok(());
        };
        let scope = device.scope;
        if visible && !device.visible && self.visible(scope) >= MAX_VISIBLE {
            return Err(ErrorCode::TooManyAttempts);
        }
        let Some(device) = self.devices.get_mut(id) else {
            return Ok(());
        };
        let changed =
            device.visible != visible || (visible && (device.name != name || device.kind != kind));
        // Each one costs a message to every socket in the scope.
        if changed && !device.changes.take(CHANGES) {
            return Err(ErrorCode::TooManyAttempts);
        }
        (device.name, device.kind, device.visible) = (name, kind, visible);
        if changed {
            self.publish(scope);
        } else {
            self.tell(id);
        }
        Ok(())
    }

    /// Delivers an invitation from `id` to `to`, and tells `id` what became of it.
    pub fn ring(&mut self, id: &str, to: String, code: String) {
        let result = self.try_ring(id, &to, code);
        if let Some(device) = self.devices.get(id) {
            device.send(ServerMessage::RingResult { to, result });
        }
    }

    /// Refusal by the limit that outlasts a socket, decided by the caller.
    pub fn refuse(&self, id: &str, to: String) {
        if let Some(device) = self.devices.get(id) {
            let result = RingResult::Limited;
            device.send(ServerMessage::RingResult { to, result });
        }
    }

    fn try_ring(&mut self, id: &str, to: &str, code: String) -> RingResult {
        let rate = self.config.rings;
        let now = Instant::now();
        let Some(from) = self.devices.get_mut(id) else {
            return RingResult::Gone;
        };
        if !from.rings.take(rate) {
            return RingResult::Limited;
        }
        let (scope, info, address) = (from.scope, from.info(id), from.address);
        // Unlisted, elsewhere and unknown are one answer, so that ids cannot be probed.
        let Some(target) = self
            .devices
            .get(to)
            .filter(|d| d.visible && d.scope == scope && to != id)
        else {
            return RingResult::Gone;
        };
        let cooling = self.declined.iter().any(|d| {
            let same_address = address.is_some() && d.address == address;
            d.until > now
                && (((d.from == id || same_address) && d.by == to) || (d.from == to && d.by == id))
        });
        if cooling {
            return RingResult::Limited;
        }
        if target.ringing.as_ref().is_some_and(|r| r.until > now) {
            return RingResult::Busy;
        }
        let waiting = self.devices.values().any(|d| {
            d.ringing
                .as_ref()
                .is_some_and(|r| r.from == id && r.until > now)
        });
        if waiting {
            return RingResult::Limited;
        }
        let until = now + self.config.ring_ttl;
        let Some(target) = self.devices.get_mut(to) else {
            return RingResult::Gone;
        };
        target.ringing = Some(Ring {
            from: id.to_owned(),
            until,
        });
        target.send(ServerMessage::Ringing { from: info, code });
        RingResult::Delivered
    }

    pub fn answer(&mut self, id: &str, from: String, accept: bool) {
        let now = Instant::now();
        let Some(device) = self.devices.get_mut(id) else {
            return;
        };
        if device
            .ringing
            .take_if(|r| r.from == from && r.until > now)
            .is_none()
        {
            // Too late, or never invited: whatever the browser still shows can go.
            device.send(ServerMessage::RingEnded { from });
            return;
        }
        if !accept && self.declined.len() < MAX_DECLINED {
            self.declined.push(Declined {
                address: self.devices.get(&from).and_then(|d| d.address),
                from: from.clone(),
                by: id.to_owned(),
                until: now + self.config.decline_cooldown,
            });
        }
        if let Some(inviter) = self.devices.get(&from) {
            inviter.send(ServerMessage::RingResult {
                to: id.to_owned(),
                result: if accept {
                    RingResult::Accepted
                } else {
                    RingResult::Declined
                },
            });
        }
    }

    pub fn remove(&mut self, id: &str) {
        let Some(device) = self.devices.remove(id) else {
            return;
        };
        if let Some(ring) = &device.ringing
            && let Some(inviter) = self.devices.get(&ring.from)
        {
            inviter.send(ServerMessage::RingResult {
                to: id.to_owned(),
                result: RingResult::Gone,
            });
        }
        for other in self.devices.values_mut() {
            if other.ringing.take_if(|r| r.from == id).is_some() {
                other.send(ServerMessage::RingEnded {
                    from: id.to_owned(),
                });
            }
        }
        if device.visible {
            self.publish(device.scope);
        }
    }

    pub fn sweep(&mut self) {
        let now = Instant::now();
        self.declined.retain(|d| d.until > now);
        for device in self.devices.values_mut() {
            if let Some(ring) = device.ringing.take_if(|r| r.until <= now) {
                device.send(ServerMessage::RingEnded { from: ring.from });
            }
        }
    }

    fn visible(&self, scope: Scope) -> usize {
        self.devices
            .values()
            .filter(|d| d.visible && d.scope == scope)
            .count()
    }

    fn listed(&self, scope: Scope) -> Vec<RadarDevice> {
        self.devices
            .iter()
            .filter(|(_, d)| d.visible && d.scope == scope)
            .map(|(id, d)| d.info(id))
            .collect()
    }

    /// Sends one device the list of the others.
    fn tell(&self, id: &str) {
        if let Some(device) = self.devices.get(id) {
            let mut devices = self.listed(device.scope);
            devices.retain(|d| d.id != id);
            device.send(ServerMessage::Present { devices });
        }
    }

    fn publish(&self, scope: Scope) {
        let listed = self.listed(scope);
        for (id, device) in self.devices.iter().filter(|(_, d)| d.scope == scope) {
            let devices = listed.iter().filter(|d| &d.id != id).cloned().collect();
            device.send(ServerMessage::Present { devices });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scopes_follow_the_address() {
        let network = |a: &str| scope_of(Discovery::Network, a.parse().ok());
        for private in [
            "10.1.2.3",
            "192.168.0.9",
            "127.0.0.1",
            "::",
            "fd00::",
            "fe80::",
        ] {
            assert_eq!(network(private), Some(None), "{private}");
        }
        for public in ["203.0.113.7", "2001:db8:1::"] {
            assert_eq!(network(public), Some(public.parse().ok()), "{public}");
        }
        assert_eq!(scope_of(Discovery::Network, None), None);
        assert_eq!(scope_of(Discovery::Server, None), Some(None));
        assert_eq!(scope_of(Discovery::Off, "10.0.0.1".parse().ok()), None);
    }
}
