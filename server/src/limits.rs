//! What one visitor may use, and who counts as one visitor.

use std::{
    collections::HashMap,
    net::{IpAddr, Ipv6Addr},
    sync::{Arc, Mutex, PoisonError},
    time::Instant,
};

use axum::http::HeaderMap;

/// Bounds the memory an attacker with many addresses can use.
const MAX_CLIENTS: usize = 10_000;

/// Who a request counts as, for every limit.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Client {
    /// No proxy is trusted to name visitors, so nobody can be told apart: only shared limits
    /// apply. An allowance here would be one for all visitors together.
    Anyone,
    /// A trusted proxy names visitors, but not this one: its header is missing or malformed. All
    /// of these count as one visitor. Exempting them would let anyone who can get such a request
    /// through take what the verified visitors need.
    Unverified,
    /// The address the trusted proxy saw.
    At(IpAddr),
}

impl Client {
    /// The verified address, if there is one.
    pub fn address(self) -> Option<IpAddr> {
        match self {
            Self::At(address) => Some(address),
            Self::Anyone | Self::Unverified => None,
        }
    }

    /// Whether this is a visitor of its own, with an allowance.
    pub fn is_counted(self) -> bool {
        self != Self::Anyone
    }
}

/// `burst` actions at once, then `per_second` more.
#[derive(Debug, Clone, Copy)]
pub struct Rate {
    pub burst: u32,
    pub per_second: f64,
}

#[derive(Debug, Clone, Copy)]
pub struct Limit {
    /// Applies to each visitor.
    pub client: Rate,
    /// Applies to everyone together when visitors cannot be told apart. Generous and quick to
    /// refill, so that one noisy client cannot lock the others out for long.
    pub global: Rate,
}

#[derive(Debug)]
pub struct Bucket {
    tokens: f64,
    at: Instant,
}

impl Bucket {
    pub fn full(rate: Rate) -> Self {
        Self {
            tokens: f64::from(rate.burst),
            at: Instant::now(),
        }
    }

    fn refill(&mut self, rate: Rate) {
        let now = Instant::now();
        let added = now.duration_since(self.at).as_secs_f64() * rate.per_second;
        self.tokens = (self.tokens + added).min(f64::from(rate.burst));
        self.at = now;
    }

    pub fn take(&mut self, rate: Rate) -> bool {
        self.refill(rate);
        let allowed = self.tokens >= 1.0;
        if allowed {
            self.tokens -= 1.0;
        }
        allowed
    }
}

pub struct Limiter {
    limit: Limit,
    buckets: Mutex<(Bucket, HashMap<Client, Bucket>)>,
}

impl Limiter {
    pub fn new(limit: Limit) -> Self {
        Self {
            limit,
            buckets: Mutex::new((Bucket::full(limit.global), HashMap::new())),
        }
    }

    pub fn allow(&self, client: Client) -> bool {
        let mut buckets = self.buckets.lock().unwrap_or_else(PoisonError::into_inner);
        let (global, clients) = &mut *buckets;
        let rate = self.limit.client;
        if client.is_counted() {
            if clients.len() >= MAX_CLIENTS && !clients.contains_key(&client) {
                expire(clients, rate);
            }
            if clients.len() < MAX_CLIENTS || clients.contains_key(&client) {
                return clients
                    .entry(client)
                    .or_insert_with(|| Bucket::full(rate))
                    .take(rate);
            }
        }
        global.take(self.limit.global)
    }

    /// Forgets visitors whose bucket has filled up again: they are no different from new ones.
    pub fn sweep(&self) {
        let mut buckets = self.buckets.lock().unwrap_or_else(PoisonError::into_inner);
        expire(&mut buckets.1, self.limit.client);
    }
}

/// How many sockets each visitor has open.
#[derive(Clone, Default)]
pub struct Open(Arc<Mutex<HashMap<Client, usize>>>);

/// Counts one socket until dropped.
pub struct Held {
    open: Open,
    client: Client,
}

impl Open {
    /// None if this visitor already has `max` sockets.
    pub fn hold(&self, client: Client, max: usize) -> Option<Held> {
        if client.is_counted() {
            let mut open = self.0.lock().unwrap_or_else(PoisonError::into_inner);
            let count = open.entry(client).or_default();
            if *count >= max {
                return None;
            }
            *count += 1;
        }
        Some(Held {
            open: self.clone(),
            client,
        })
    }
}

impl Drop for Held {
    fn drop(&mut self) {
        let mut open = self.open.0.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(count) = open.get_mut(&self.client) {
            *count -= 1;
            if *count == 0 {
                open.remove(&self.client);
            }
        }
    }
}

fn expire(clients: &mut HashMap<Client, Bucket>, rate: Rate) {
    clients.retain(|_, bucket| {
        bucket.refill(rate);
        bucket.tokens < f64::from(rate.burst)
    });
}

/// The header the trusted proxy uses to name the visitor.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClientIpHeader {
    /// The last entry counts, because earlier ones are whatever the client sent.
    XForwardedFor,
    /// One address, set by Cloudflare. For hosts behind it, such as Render's public web services,
    /// where the last `X-Forwarded-For` entry is one of the host's own balancers.
    CfConnectingIp,
}

/// Who is asking. Headers count for nothing unless a proxy is trusted to set them.
pub fn identify(headers: &HeaderMap, trust_proxy: bool, header: ClientIpHeader) -> Client {
    if !trust_proxy {
        return Client::Anyone;
    }
    client_address(headers, header).map_or(Client::Unverified, Client::At)
}

/// The address the trusted proxy saw, or None if it cannot be verified. IPv6 is grouped by /64,
/// which one household usually owns entirely.
fn client_address(headers: &HeaderMap, header: ClientIpHeader) -> Option<IpAddr> {
    let value = match header {
        ClientIpHeader::XForwardedFor => headers
            .get_all("x-forwarded-for")
            .iter()
            .next_back()?
            .to_str()
            .ok()?
            .rsplit(',')
            .next()?,
        ClientIpHeader::CfConnectingIp => {
            let mut values = headers.get_all("cf-connecting-ip").iter();
            let value = values.next()?.to_str().ok()?;
            // Two of them means something other than Cloudflare added one.
            if values.next().is_some() {
                return None;
            }
            value
        }
    };
    let address: IpAddr = value.trim().parse().ok()?;
    // Else every IPv4-mapped address would fall into the same /64.
    Some(match address.to_canonical() {
        IpAddr::V6(v6) => IpAddr::V6(Ipv6Addr::from(u128::from(v6) & (u128::MAX << 64))),
        v4 => v4,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(address: &str) -> Client {
        Client::At(address.parse().expect("address"))
    }

    #[test]
    fn idle_addresses_are_forgotten() {
        let rate = Rate {
            burst: 1,
            per_second: 1000.0,
        };
        let limiter = Limiter::new(Limit {
            client: rate,
            global: rate,
        });
        limiter.allow(at("1.1.1.1"));
        std::thread::sleep(std::time::Duration::from_millis(10));
        limiter.sweep();
        assert!(limiter.buckets.lock().expect("lock").1.is_empty());
    }

    #[test]
    fn only_the_last_forwarded_entry_counts() {
        let mut headers = HeaderMap::new();
        headers.append("x-forwarded-for", "1.1.1.1".parse().expect("header"));
        headers.append(
            "x-forwarded-for",
            "2.2.2.2, 2001:db8::1:2:3".parse().expect("header"),
        );
        let read =
            |headers: &HeaderMap, trust| identify(headers, trust, ClientIpHeader::XForwardedFor);
        assert_eq!(read(&headers, false), Client::Anyone);
        assert_eq!(read(&headers, true), at("2001:db8::"));
        headers.append("x-forwarded-for", "::ffff:3.3.3.3".parse().expect("header"));
        assert_eq!(read(&headers, true), at("3.3.3.3"));
        headers.append("x-forwarded-for", "4.4.4.4, ".parse().expect("header"));
        assert_eq!(read(&headers, true), Client::Unverified);
    }

    #[test]
    fn the_cloudflare_header_must_be_one_address() {
        let read = |values: &[&str]| {
            let mut headers = HeaderMap::new();
            headers.append("x-forwarded-for", "9.9.9.9".parse().expect("header"));
            for value in values {
                headers.append("cf-connecting-ip", value.parse().expect("header"));
            }
            identify(&headers, true, ClientIpHeader::CfConnectingIp)
        };
        assert_eq!(read(&["1.1.1.1"]), at("1.1.1.1"));
        assert_eq!(read(&["2001:db8::1:2:3"]), at("2001:db8::"));
        // Unverifiable: never fall back to what else the request claims.
        assert_eq!(read(&[]), Client::Unverified);
        assert_eq!(read(&["1.1.1.1, 2.2.2.2"]), Client::Unverified);
        assert_eq!(read(&["1.1.1.1", "2.2.2.2"]), Client::Unverified);
        assert_eq!(read(&["unknown"]), Client::Unverified);
    }
}
