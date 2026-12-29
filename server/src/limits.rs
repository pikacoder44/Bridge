//! Token buckets. One per client address when a trusted proxy names it, otherwise one shared.

use std::{
    collections::HashMap,
    net::{IpAddr, Ipv6Addr},
    sync::{Arc, Mutex, PoisonError},
    time::Instant,
};

use axum::http::HeaderMap;

/// Bounds the memory an attacker with many addresses can use.
const MAX_CLIENTS: usize = 10_000;

/// `burst` actions at once, then `per_second` more.
#[derive(Debug, Clone, Copy)]
pub struct Rate {
    pub burst: u32,
    pub per_second: f64,
}

#[derive(Debug, Clone, Copy)]
pub struct Limit {
    /// Applies to each client address.
    pub client: Rate,
    /// Applies to everyone together when addresses are unknown. Generous and quick to refill, so
    /// that one noisy client cannot lock the others out for long.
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
    buckets: Mutex<(Bucket, HashMap<IpAddr, Bucket>)>,
}

impl Limiter {
    pub fn new(limit: Limit) -> Self {
        Self {
            limit,
            buckets: Mutex::new((Bucket::full(limit.global), HashMap::new())),
        }
    }

    pub fn allow(&self, client: Option<IpAddr>) -> bool {
        let mut buckets = self.buckets.lock().unwrap_or_else(PoisonError::into_inner);
        let (global, clients) = &mut *buckets;
        let rate = self.limit.client;
        if let Some(address) = client {
            if clients.len() >= MAX_CLIENTS && !clients.contains_key(&address) {
                expire(clients, rate);
            }
            if clients.len() < MAX_CLIENTS || clients.contains_key(&address) {
                return clients
                    .entry(address)
                    .or_insert_with(|| Bucket::full(rate))
                    .take(rate);
            }
        }
        global.take(self.limit.global)
    }

    /// Forgets addresses whose bucket has filled up again: they are no different from new ones.
    pub fn sweep(&self) {
        let mut buckets = self.buckets.lock().unwrap_or_else(PoisonError::into_inner);
        expire(&mut buckets.1, self.limit.client);
    }
}

/// How many sockets each known address has open.
#[derive(Clone, Default)]
pub struct Open(Arc<Mutex<HashMap<IpAddr, usize>>>);

/// Counts one socket until dropped.
pub struct Held {
    open: Open,
    client: Option<IpAddr>,
}

impl Open {
    /// None if this address already has `max` sockets. Unknown addresses are not counted.
    pub fn hold(&self, client: Option<IpAddr>, max: usize) -> Option<Held> {
        if let Some(address) = client {
            let mut open = self.0.lock().unwrap_or_else(PoisonError::into_inner);
            let count = open.entry(address).or_default();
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
        let Some(address) = self.client else {
            return;
        };
        let mut open = self.open.0.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(count) = open.get_mut(&address) {
            *count -= 1;
            if *count == 0 {
                open.remove(&address);
            }
        }
    }
}

fn expire(clients: &mut HashMap<IpAddr, Bucket>, rate: Rate) {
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

/// The address the trusted proxy saw, or None if it cannot be verified. IPv6 is grouped by /64,
/// which one household usually owns entirely.
pub fn client_address(
    headers: &HeaderMap,
    trust_proxy: bool,
    header: ClientIpHeader,
) -> Option<IpAddr> {
    if !trust_proxy {
        return None;
    }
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
        limiter.allow("1.1.1.1".parse().ok());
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
        let read = |headers: &HeaderMap, trust| {
            client_address(headers, trust, ClientIpHeader::XForwardedFor)
        };
        assert_eq!(read(&headers, false), None);
        assert_eq!(read(&headers, true), "2001:db8::".parse().ok());
        headers.append("x-forwarded-for", "::ffff:3.3.3.3".parse().expect("header"));
        assert_eq!(read(&headers, true), "3.3.3.3".parse().ok());
    }

    #[test]
    fn the_cloudflare_header_must_be_one_address() {
        let read = |values: &[&str]| {
            let mut headers = HeaderMap::new();
            headers.append("x-forwarded-for", "9.9.9.9".parse().expect("header"));
            for value in values {
                headers.append("cf-connecting-ip", value.parse().expect("header"));
            }
            client_address(&headers, true, ClientIpHeader::CfConnectingIp)
        };
        assert_eq!(read(&["1.1.1.1"]), "1.1.1.1".parse().ok());
        assert_eq!(read(&["2001:db8::1:2:3"]), "2001:db8::".parse().ok());
        // Unverifiable: never fall back to what else the request claims.
        assert_eq!(read(&[]), None);
        assert_eq!(read(&["1.1.1.1, 2.2.2.2"]), None);
        assert_eq!(read(&["1.1.1.1", "2.2.2.2"]), None);
        assert_eq!(read(&["unknown"]), None);
    }
}
