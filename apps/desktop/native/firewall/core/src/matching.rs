// SPDX-License-Identifier: GPL-3.0-only
use crate::types::*;
use std::{
    borrow::Borrow,
    collections::HashSet,
    fmt,
    hash::{Hash, Hasher},
    net::IpAddr,
    ops::Deref,
    sync::Arc,
};

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct BlockEntry(Arc<str>);

impl BlockEntry {
    pub fn as_str(&self) -> &str {
        &self.0
    }
}
impl Deref for BlockEntry {
    type Target = str;
    fn deref(&self) -> &str {
        &self.0
    }
}
impl AsRef<str> for BlockEntry {
    fn as_ref(&self) -> &str {
        &self.0
    }
}
impl Borrow<str> for BlockEntry {
    fn borrow(&self) -> &str {
        &self.0
    }
}
impl Hash for BlockEntry {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.as_str().hash(state);
    }
}
impl From<&str> for BlockEntry {
    fn from(value: &str) -> Self {
        Self(Arc::from(value))
    }
}
impl From<String> for BlockEntry {
    fn from(value: String) -> Self {
        Self(Arc::from(value))
    }
}
impl PartialEq<str> for BlockEntry {
    fn eq(&self, other: &str) -> bool {
        self.as_str() == other
    }
}
impl PartialEq<&str> for BlockEntry {
    fn eq(&self, other: &&str) -> bool {
        self.as_str() == *other
    }
}
impl PartialEq<String> for BlockEntry {
    fn eq(&self, other: &String) -> bool {
        self.as_str() == other.as_str()
    }
}
impl fmt::Debug for BlockEntry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Debug::fmt(self.as_str(), f)
    }
}
impl fmt::Display for BlockEntry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Display::fmt(self.as_str(), f)
    }
}
impl serde::Serialize for BlockEntry {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.as_str())
    }
}
impl<'de> serde::Deserialize<'de> for BlockEntry {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Visitor;
        impl serde::de::Visitor<'_> for Visitor {
            type Value = BlockEntry;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a string")
            }
            fn visit_str<E: serde::de::Error>(self, value: &str) -> Result<Self::Value, E> {
                Ok(BlockEntry::from(value))
            }
            fn visit_string<E: serde::de::Error>(self, value: String) -> Result<Self::Value, E> {
                Ok(BlockEntry::from(value))
            }
        }
        deserializer.deserialize_str(Visitor)
    }
}

pub const MAX_LIST_BYTES: usize = 50 * 1024 * 1024;
pub const MAX_LIST_ENTRIES: usize = 1_000_000;

pub(crate) fn parse_literal(value: &str) -> Option<IpAddr> {
    let value = value.trim();
    let value = value
        .strip_prefix('[')
        .and_then(|v| v.strip_suffix(']'))
        .unwrap_or(value);
    // A zone (fe80::1%en0) names the local interface, not a different peer.
    let value = match value.split_once('%') {
        Some((ip, _)) if ip.contains(':') => ip,
        _ => value,
    };
    value.parse().ok()
}

/// One spelling per peer: brackets and IPv6 zone dropped, IPv4-mapped IPv6 as IPv4.
pub fn parse_ip(value: &str) -> Option<IpAddr> {
    parse_literal(value).map(|ip| ip.to_canonical())
}

/// An IP or CIDR as (network, prefix); a bare IP has a full-length prefix. A network
/// inside ::ffff:0:0/96 is its IPv4 equivalent, matching canonical flow addresses.
pub fn parse_network(value: &str) -> Option<(IpAddr, u8)> {
    let (ip, prefix) = match value.split_once('/') {
        Some((ip, prefix)) => (parse_literal(ip)?, Some(prefix.trim().parse::<u8>().ok()?)),
        None => (parse_literal(value)?, None),
    };
    let bits = if ip.is_ipv4() { 32 } else { 128 };
    let prefix = prefix.unwrap_or(bits);
    if prefix > bits {
        return None;
    }
    Some(match ip.to_canonical() {
        IpAddr::V4(v4) if ip.is_ipv6() && prefix >= 96 => (IpAddr::V4(v4), prefix - 96),
        _ => (ip, prefix),
    })
}

/// Address text for a flow: canonical when it is an IP, otherwise trimmed as received.
pub fn normalize_address(value: &str) -> String {
    parse_ip(value).map_or_else(|| value.trim().to_owned(), |ip| ip.to_string())
}

pub fn normalize_remote(value: &str) -> Result<String, FirewallErrorCode> {
    let value = value.trim().trim_end_matches('.').to_ascii_lowercase();
    if value.contains('/') || parse_literal(&value).is_some() {
        // Canonical text, so equivalent spellings compare equal and dedupe.
        let (ip, prefix) = parse_network(&value).ok_or(FirewallErrorCode::RuleInvalid)?;
        return Ok(if value.contains('/') {
            format!("{ip}/{prefix}")
        } else {
            ip.to_string()
        });
    }
    let host = value.strip_prefix("*.").unwrap_or(&value);
    if host.is_empty() || host.len() > 253 || parse_literal(host).is_some() {
        return Err(FirewallErrorCode::RuleInvalid);
    }
    if host.split('.').all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'-')
    }) {
        Ok(value)
    } else {
        Err(FirewallErrorCode::RuleInvalid)
    }
}

pub(crate) fn address(ip: IpAddr) -> (u128, u8) {
    match ip {
        IpAddr::V4(ip) => (u32::from(ip) as u128, 32),
        IpAddr::V6(ip) => (u128::from(ip), 128),
    }
}
pub(crate) fn masked(ip: u128, bits: u8, prefix: u8) -> u128 {
    if prefix == 0 {
        0
    } else {
        ip >> (bits - prefix) << (bits - prefix)
    }
}

pub(crate) fn wildcard_suffix_matches(host: &str, suffix: &str) -> bool {
    host.len() > suffix.len() + 1
        && host.ends_with(suffix)
        && host.as_bytes()[host.len() - suffix.len() - 1] == b'.'
}

pub fn remote_matches(rule: &str, ip: &str, host: Option<&str>) -> bool {
    if rule.contains('/') || parse_literal(rule).is_some() {
        return parse_network(rule)
            .zip(parse_ip(ip))
            .is_some_and(|((network, prefix), ip)| {
                let (network, bits) = address(network);
                let (ip, other) = address(ip);
                bits == other && masked(network, bits, prefix) == masked(ip, bits, prefix)
            });
    }
    let Some(host) = host else {
        return false;
    };
    let trimmed = host.trim_end_matches('.');
    let lower;
    let host = if trimmed.bytes().any(|b| b.is_ascii_uppercase()) {
        lower = trimmed.to_ascii_lowercase();
        lower.as_str()
    } else {
        trimmed
    };
    if let Some(suffix) = rule.strip_prefix("*.") {
        wildcard_suffix_matches(host, suffix)
    } else {
        rule == host
    }
}

#[derive(Default, Debug, Clone)]
pub struct BlockIndex {
    hosts: HashSet<BlockEntry>,
    wildcards: HashSet<BlockEntry>,
    networks: HashSet<(u128, u8, u8)>,
    v4_prefixes: u64,
    v6_prefixes: u128,
    v6_prefix_128: bool,
}
impl BlockIndex {
    pub fn new(entries: &[String]) -> Self {
        let mut index = Self::default();
        for item in entries {
            index.insert_entry(item.as_str(), None);
        }
        index
    }
    pub fn from_entries(entries: &[BlockEntry]) -> Self {
        let mut index = Self::default();
        for item in entries {
            index.insert_entry(item.as_str(), Some(item));
        }
        index
    }
    fn insert_entry(&mut self, item: &str, shared: Option<&BlockEntry>) {
        if let Some((ip, prefix)) = parse_network(item) {
            let (ip, bits) = address(ip);
            self.networks
                .insert((masked(ip, bits, prefix), bits, prefix));
            if bits == 32 {
                self.v4_prefixes |= 1u64 << prefix;
            } else if prefix == 128 {
                self.v6_prefix_128 = true;
            } else {
                self.v6_prefixes |= 1u128 << prefix;
            }
        } else if item.contains('/') {
            // Invalid CIDR; ignored like parse_network None.
        } else if let Some(suffix) = item.strip_prefix("*.") {
            self.wildcards.insert(BlockEntry::from(suffix));
        } else if let Some(shared) = shared {
            self.hosts.insert(shared.clone());
        } else {
            self.hosts.insert(BlockEntry::from(item));
        }
    }
    pub fn has_networks(&self) -> bool {
        !self.networks.is_empty()
    }
    #[cfg(test)]
    pub(crate) fn host_ptr(&self, host: &str) -> Option<*const u8> {
        self.hosts.get(host).map(|entry| entry.as_str().as_ptr())
    }
    pub(crate) fn matches_parsed(&self, ip: Option<(u128, u8)>, host: Option<&str>) -> bool {
        if !self.networks.is_empty()
            && let Some((ip, bits)) = ip
        {
            if bits == 32 {
                let mut mask = self.v4_prefixes;
                while mask != 0 {
                    let prefix = mask.trailing_zeros() as u8;
                    mask &= mask - 1;
                    if self
                        .networks
                        .contains(&(masked(ip, 32, prefix), 32, prefix))
                    {
                        return true;
                    }
                }
            } else {
                if self.v6_prefix_128 && self.networks.contains(&(ip, 128, 128)) {
                    return true;
                }
                let mut mask = self.v6_prefixes;
                while mask != 0 {
                    let prefix = mask.trailing_zeros() as u8;
                    mask &= mask - 1;
                    if self
                        .networks
                        .contains(&(masked(ip, 128, prefix), 128, prefix))
                    {
                        return true;
                    }
                }
            }
        }
        if let Some(host) = host {
            if self.hosts.contains(host) {
                return true;
            }
            if !self.wildcards.is_empty() {
                for (position, _) in host.match_indices('.') {
                    if self.wildcards.contains(&host[position + 1..]) {
                        return true;
                    }
                }
            }
        }
        false
    }
    pub fn matches(&self, ip: &str, host: Option<&str>) -> bool {
        let parsed_ip = (!self.networks.is_empty())
            .then(|| parse_ip(ip).map(address))
            .flatten();
        let parsed_host = if !self.hosts.is_empty() || !self.wildcards.is_empty() {
            host.map(|raw| {
                let trimmed = raw.trim_end_matches('.');
                if trimmed.bytes().any(|b| b.is_ascii_uppercase()) {
                    std::borrow::Cow::Owned(trimmed.to_ascii_lowercase())
                } else {
                    std::borrow::Cow::Borrowed(trimmed)
                }
            })
        } else {
            None
        };
        self.matches_parsed(parsed_ip, parsed_host.as_deref())
    }
}

// The standard hosts header (StevenBlack and most systems) maps these to loopback,
// broadcast or multicast addresses. They name this machine, not hosts to block.
const LOCAL_NAMES: &[&str] = &[
    "localhost",
    "localhost.localdomain",
    "broadcasthost",
    "local",
    "ip6-localhost",
    "ip6-loopback",
    "ip6-localnet",
    "ip6-mcastprefix",
    "ip6-allnodes",
    "ip6-allrouters",
    "ip6-allhosts",
];

fn parse_blocklist_into<T>(bytes: &[u8]) -> Result<Vec<T>, FirewallErrorCode>
where
    T: From<String> + Borrow<str> + Eq + Hash + Ord,
{
    if bytes.len() > MAX_LIST_BYTES {
        return Err(FirewallErrorCode::BlocklistTooLarge);
    }
    let text = std::str::from_utf8(bytes).map_err(|_| FirewallErrorCode::BlocklistFormat)?;
    let mut entries = HashSet::<T>::new();
    let mut count = 0;
    let mut first = true;
    for line in text.trim_start_matches('\u{feff}').lines() {
        let line = line.split('#').next().unwrap_or_default().trim();
        if line.is_empty() {
            continue;
        }
        // Skipping bad lines must not let a captive portal or error page replace a good list.
        if first && line.starts_with('<') {
            return Err(FirewallErrorCode::BlocklistFormat);
        }
        first = false;
        let parts: Vec<_> = line.split_whitespace().collect();
        // A hosts line maps names to an address; any other line is a single entry.
        let hosts = parts.len() > 1 && parse_ip(parts[0]).is_some();
        if parts.len() > 1 && !hosts {
            continue;
        }
        let values = if hosts { &parts[1..] } else { &parts[..] };
        for value in values {
            count += 1;
            if count > MAX_LIST_ENTRIES {
                return Err(FirewallErrorCode::BlocklistTooLarge);
            }
            // Underscores, Unicode and Adblock syntax can't match; skip them, keep the rest.
            let Ok(normalized) = normalize_remote(value) else {
                continue;
            };
            // An address in a hosts name column (0.0.0.0 0.0.0.0) isn't a name to block.
            if hosts && (normalized.contains('/') || parse_ip(&normalized).is_some()) {
                continue;
            }
            if !LOCAL_NAMES.contains(&normalized.as_str()) && !entries.contains(normalized.as_str())
            {
                entries.insert(T::from(normalized));
            }
        }
    }
    if entries.is_empty() {
        return Err(FirewallErrorCode::BlocklistFormat);
    }
    let mut entries: Vec<_> = entries.into_iter().collect();
    entries.sort();
    Ok(entries)
}

pub fn parse_blocklist(bytes: &[u8]) -> Result<Vec<String>, FirewallErrorCode> {
    parse_blocklist_into(bytes)
}

pub(crate) fn parse_blocklist_shared(bytes: &[u8]) -> Result<Vec<BlockEntry>, FirewallErrorCode> {
    parse_blocklist_into(bytes)
}

pub fn identity_key(app: &FirewallApp) -> String {
    if matches!(
        app.signer,
        FirewallSigner::Apple | FirewallSigner::AppStore | FirewallSigner::DeveloperId
    ) && let Some(id) = app.signing_id.as_deref()
        && let Some(team) = if app.signer == FirewallSigner::Apple {
            Some("apple")
        } else {
            app.team_id.as_deref()
        }
    {
        return format!("signed:{}", serde_json::json!([team, id]));
    }
    format!("path:{}", app.path)
}

pub fn owner_app(child: &FirewallApp, ancestors: &[FirewallApp]) -> FirewallApp {
    let team = if child.signer == FirewallSigner::Apple {
        Some("apple")
    } else {
        child.team_id.as_deref()
    };
    if !matches!(
        child.signer,
        FirewallSigner::Apple | FirewallSigner::AppStore | FirewallSigner::DeveloperId
    ) {
        return child.clone();
    }
    ancestors
        .iter()
        .rev()
        .find(|parent| {
            let parent_team = if parent.signer == FirewallSigner::Apple {
                Some("apple")
            } else {
                parent.team_id.as_deref()
            };
            team.is_some()
                && team == parent_team
                && matches!(
                    parent.signer,
                    FirewallSigner::Apple | FirewallSigner::AppStore | FirewallSigner::DeveloperId
                )
        })
        .cloned()
        .unwrap_or_else(|| child.clone())
}

// Ported from Objective-See LuLu v4.5.1, Extension/GrayList.m.
// Copyright (c) 2017 Objective-See / Patrick Wardle. GPL-3.0.
pub fn graylisted(app: &FirewallApp) -> bool {
    const IDS: &[&str] = &[
        "com.apple.nc",
        "com.apple.ftp",
        "com.apple.zsh",
        "com.apple.ksh",
        "com.apple.php",
        "com.apple.scp",
        "com.apple.ssh",
        "com.apple.bash",
        "com.apple.tcsh",
        "com.apple.curl",
        "com.apple.perl",
        "com.apple.ruby",
        "com.apple.sftp",
        "com.tcltk.tclsh",
        "com.apple.perl5",
        "com.apple.whois",
        "com.apple.python",
        "com.apple.telnet",
        "com.apple.openssh",
        "com.apple.python2",
        "com.apple.python3",
        "org.python.python",
        "com.apple.pythonw",
        "com.apple.osascript",
        // OpenNavo additions: other Apple tools that fetch or send on a user's behalf.
        "com.apple.tftp",
        "com.apple.rsync",
        "com.apple.nscurl",
        "com.apple.openssl",
        "com.apple.ldapsearch",
        "com.apple.git-remote-http",
    ];
    app.signer == FirewallSigner::Apple
        && (app
            .signing_id
            .as_deref()
            .is_some_and(|id| IDS.contains(&id))
            || std::path::Path::new(&app.path)
                .file_name()
                .and_then(|v| v.to_str())
                .is_some_and(|name| {
                    [
                        "curl",
                        "ssh",
                        "scp",
                        "sftp",
                        "nc",
                        "netcat",
                        "osascript",
                        "python",
                        "perl",
                        "ruby",
                        "php",
                        "bash",
                        "zsh",
                        "sh",
                        "nscurl",
                        "openssl",
                        "rsync",
                        "ftp",
                        "tftp",
                        "ldapsearch",
                        // Git's HTTPS transport (CommandLineTools and Xcode git-core).
                        "git-remote-http",
                        "git-remote-https",
                    ]
                    .iter()
                    .any(|tool| {
                        name == *tool
                            || name
                                .strip_prefix(tool)
                                .is_some_and(|tail| tail.starts_with(|c: char| c.is_ascii_digit()))
                    })
                }))
}
