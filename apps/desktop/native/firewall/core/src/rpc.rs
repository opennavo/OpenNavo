// SPDX-License-Identifier: GPL-3.0-only
use crate::{engine::*, types::*};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;
use std::borrow::Cow;

fn decode_take<T: DeserializeOwned>(value: &mut Value, key: &str) -> Result<T, FirewallErrorCode> {
    let field = value.get_mut(key).map(Value::take).unwrap_or(Value::Null);
    serde_json::from_value(field).map_err(|_| FirewallErrorCode::RuleInvalid)
}
fn string<'a>(value: &'a Value, key: &str) -> Result<&'a str, FirewallErrorCode> {
    value[key].as_str().ok_or(FirewallErrorCode::RuleInvalid)
}
fn take_string(value: &mut Value, key: &str) -> Result<String, FirewallErrorCode> {
    match value.get_mut(key).map(Value::take) {
        Some(Value::String(text)) => Ok(text),
        _ => Err(FirewallErrorCode::RuleInvalid),
    }
}

pub(crate) enum RpcReply {
    Null,
    Verdict(FirewallAction),
    FlowVerdict(&'static str),
    Persist,
    Processes(Vec<(u32, u64)>),
    Snapshot,
    Configured { accepted: bool, scan: bool },
    Rules,
    Rule(Box<FirewallRule>),
    Alerts(Vec<FirewallAlert>),
    Events(FirewallEventsQuery),
    Settings,
    Blocklists,
    Blocklist(FirewallBlocklist),
}

pub(crate) struct BlocklistInfos<'a>(&'a [StoredBlocklist]);
impl Serialize for BlocklistInfos<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_seq(self.0.iter().map(|b| &b.info))
    }
}

#[derive(Serialize)]
struct VerdictBody<T: Serialize> {
    verdict: T,
}

#[derive(Serialize)]
struct ConfiguredBody {
    accepted: bool,
    scan: bool,
}

pub(crate) enum RpcView<'a> {
    Null,
    Verdict(FirewallAction),
    FlowVerdict(&'static str),
    Persist(PersistentStateRef<'a>),
    Processes(&'a [(u32, u64)]),
    Snapshot(SnapshotRef<'a>),
    Configured { accepted: bool, scan: bool },
    Rules(&'a [FirewallRule]),
    Rule(&'a FirewallRule),
    Alerts(&'a [FirewallAlert]),
    Events(Vec<&'a FirewallEvent>),
    Settings(&'a FirewallSettings),
    Blocklists(BlocklistInfos<'a>),
    Blocklist(&'a FirewallBlocklist),
}

impl Serialize for RpcView<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Null => serializer.serialize_unit(),
            Self::Verdict(verdict) => VerdictBody { verdict: *verdict }.serialize(serializer),
            Self::FlowVerdict(verdict) => VerdictBody { verdict: *verdict }.serialize(serializer),
            Self::Persist(state) => state.serialize(serializer),
            Self::Processes(processes) => processes.serialize(serializer),
            Self::Snapshot(snapshot) => snapshot.serialize(serializer),
            Self::Configured { accepted, scan } => ConfiguredBody {
                accepted: *accepted,
                scan: *scan,
            }
            .serialize(serializer),
            Self::Rules(rules) => rules.serialize(serializer),
            Self::Rule(rule) => rule.serialize(serializer),
            Self::Alerts(alerts) => alerts.serialize(serializer),
            Self::Events(events) => events.serialize(serializer),
            Self::Settings(settings) => settings.serialize(serializer),
            Self::Blocklists(lists) => lists.serialize(serializer),
            Self::Blocklist(list) => list.serialize(serializer),
        }
    }
}

#[derive(Deserialize)]
struct OpProbe<'a> {
    #[serde(borrow)]
    op: Option<Cow<'a, str>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DirectRestore {
    #[serde(default)]
    at: Option<i64>,
    #[serde(default)]
    day_start: Option<i64>,
    #[serde(default)]
    now: Option<u64>,
    state: Persistent,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DirectBlocklistLoad<'a> {
    #[serde(default)]
    at: Option<i64>,
    #[serde(default)]
    day_start: Option<i64>,
    #[serde(default)]
    now: Option<u64>,
    #[serde(default, borrow)]
    id: Option<Cow<'a, str>>,
    #[serde(borrow)]
    source: Cow<'a, str>,
    #[serde(borrow)]
    name: Cow<'a, str>,
    #[serde(borrow)]
    text: Cow<'a, str>,
}

impl Engine {
    pub fn request(&mut self, request: Value) -> Result<Value, FirewallErrorCode> {
        let reply = self.dispatch_rpc(request)?;
        serde_json::to_value(self.rpc_view(&reply)).map_err(|_| FirewallErrorCode::RuleInvalid)
    }

    pub(crate) fn request_slice(&mut self, request: &[u8]) -> Result<RpcReply, FirewallErrorCode> {
        if request.len() > 64 * 1024
            && let Ok(probe) = serde_json::from_slice::<OpProbe<'_>>(request)
        {
            match probe.op.as_deref() {
                Some("restore") => {
                    if let Ok(req) = serde_json::from_slice::<DirectRestore>(request) {
                        let at = req.at.unwrap_or_default();
                        if let Some(day) = req.day_start {
                            self.set_day(day);
                        }
                        if let Some(now) = req.now {
                            self.expire(now, at);
                        }
                        *self = Self::restore(req.state)?;
                        return Ok(RpcReply::Null);
                    }
                }
                Some("blocklist_load") => {
                    if let Ok(req) = serde_json::from_slice::<DirectBlocklistLoad<'_>>(request) {
                        let at = req.at.unwrap_or_default();
                        if let Some(day) = req.day_start {
                            self.set_day(day);
                        }
                        if let Some(now) = req.now {
                            self.expire(now, at);
                        }
                        let info = self.blocklist_load(
                            req.id.as_deref(),
                            req.source.into_owned(),
                            req.name.into_owned(),
                            req.text.as_bytes(),
                            at,
                        )?;
                        return Ok(RpcReply::Blocklist(info));
                    }
                }
                _ => {}
            }
        }
        let value: Value =
            serde_json::from_slice(request).map_err(|_| FirewallErrorCode::RuleInvalid)?;
        self.dispatch_rpc(value)
    }

    pub(crate) fn rpc_view<'a>(&'a self, reply: &'a RpcReply) -> RpcView<'a> {
        match reply {
            RpcReply::Null => RpcView::Null,
            RpcReply::Verdict(verdict) => RpcView::Verdict(*verdict),
            RpcReply::FlowVerdict(verdict) => RpcView::FlowVerdict(verdict),
            RpcReply::Persist => RpcView::Persist(self.persistent_ref()),
            RpcReply::Processes(processes) => RpcView::Processes(processes),
            RpcReply::Snapshot => RpcView::Snapshot(self.snapshot_ref()),
            RpcReply::Configured { accepted, scan } => RpcView::Configured {
                accepted: *accepted,
                scan: *scan,
            },
            RpcReply::Rules => RpcView::Rules(&self.state.rules),
            RpcReply::Rule(rule) => RpcView::Rule(rule),
            RpcReply::Alerts(alerts) => RpcView::Alerts(alerts),
            RpcReply::Events(query) => {
                let mut events: Vec<_> = self
                    .state
                    .events
                    .iter()
                    .filter(|e| {
                        query.before.is_none_or(|before| {
                            e.at < before
                                || (e.at == before
                                    && query.before_id.as_ref().is_some_and(|id| &e.id < id))
                        }) && (!query.blocked_only || e.action == FirewallAction::Block)
                    })
                    .collect();
                events.sort_by(|a, b| b.at.cmp(&a.at).then_with(|| b.id.cmp(&a.id)));
                events.truncate(query.limit.min(1000) as usize);
                RpcView::Events(events)
            }
            RpcReply::Settings => RpcView::Settings(&self.state.settings),
            RpcReply::Blocklists => RpcView::Blocklists(BlocklistInfos(&self.state.blocklists)),
            RpcReply::Blocklist(list) => RpcView::Blocklist(list),
        }
    }

    fn dispatch_rpc(&mut self, mut request: Value) -> Result<RpcReply, FirewallErrorCode> {
        let at = request["at"].as_i64().unwrap_or_default();
        if let Some(day) = request["dayStart"].as_i64() {
            self.set_day(day);
        }
        if let Some(now) = request["now"].as_u64() {
            self.expire(now, at);
        }
        let op = take_string(&mut request, "op")?;
        match op.as_str() {
            "suspend" => {
                self.suspend(at);
                Ok(RpcReply::Null)
            }
            "resume" => {
                self.resume();
                Ok(RpcReply::Null)
            }
            "cancel" => {
                self.cancel(string(&request, "id")?, at);
                Ok(RpcReply::Null)
            }
            "timeout" => {
                self.timeout(string(&request, "id")?, at);
                Ok(RpcReply::Null)
            }
            "flow_details" => {
                let id = take_string(&mut request, "id")?;
                let args = decode_take(&mut request, "args")?;
                let ancestors = decode_take(&mut request, "ancestors")?;
                self.flow_details(&id, args, ancestors);
                Ok(RpcReply::Null)
            }
            "bypass" => {
                let identified = request["identified"].as_bool().unwrap_or(false);
                let released = request["released"].as_bool().unwrap_or(false);
                let flow = decode_take(&mut request, "flow")?;
                let verdict = self.bypass(flow, identified, released);
                Ok(RpcReply::Verdict(verdict))
            }
            "restore" => {
                *self = Self::restore(decode_take(&mut request, "state")?)?;
                Ok(RpcReply::Null)
            }
            "persist" => Ok(RpcReply::Persist),
            "heartbeat" => {
                self.connect(
                    request["now"]
                        .as_u64()
                        .ok_or(FirewallErrorCode::Disconnected)?,
                );
                Ok(RpcReply::Null)
            }
            "disconnect" => {
                self.disconnect(at);
                Ok(RpcReply::Null)
            }
            "tick" => {
                let now = request["now"]
                    .as_u64()
                    .ok_or(FirewallErrorCode::Disconnected)?;
                let alive = decode_take(&mut request, "alive")?;
                self.tick(now, at, &alive);
                Ok(RpcReply::Null)
            }
            "processes" => Ok(RpcReply::Processes(self.processes())),
            "flow" => {
                let flow = decode_take(&mut request, "flow")?;
                let verdict = match self.flow(flow) {
                    Some(FirewallAction::Allow) => "allow",
                    Some(FirewallAction::Block) => "block",
                    None => "pause",
                };
                Ok(RpcReply::FlowVerdict(verdict))
            }
            "snapshot" => Ok(RpcReply::Snapshot),
            "configure" => {
                // Older hosts omit it: keep what the extension already has.
                let fresh = request["fresh"].as_bool().unwrap_or(false);
                let id = take_string(&mut request, "id")?;
                let settings = decode_take(&mut request, "settings")?;
                let scan = self.configure(id, settings, fresh, at);
                Ok(RpcReply::Configured {
                    accepted: true,
                    scan,
                })
            }
            "reset" => {
                self.reset();
                Ok(RpcReply::Null)
            }
            "baseline_add" => {
                let scan = request.get_mut("scan").and_then(|v| match Value::take(v) {
                    Value::String(s) => Some(s),
                    _ => None,
                });
                let apps = decode_take(&mut request, "apps")?;
                self.baseline_add(apps, scan.as_deref(), at);
                Ok(RpcReply::Null)
            }
            "baseline_finish" => {
                self.baseline_finish(request["scan"].as_str());
                Ok(RpcReply::Null)
            }
            "rules" => Ok(RpcReply::Rules),
            "rule_save" => {
                let input: FirewallRuleInput = decode_take(&mut request, "input")?;
                if input.app_key.is_some() && input.app_path.is_some() {
                    return Err(FirewallErrorCode::RuleInvalid);
                }
                let app = if input.app_path.is_some() {
                    Some(self.remember(decode_take(&mut request, "identifiedApp")?))
                } else if let Some(key) = &input.app_key {
                    Some(self.known_app(key).ok_or(FirewallErrorCode::RuleInvalid)?)
                } else {
                    None
                };
                Ok(RpcReply::Rule(Box::new(self.save_rule(input, app, at)?)))
            }
            "rule_delete" => {
                let ids: Vec<String> = decode_take(&mut request, "ids")?;
                self.delete_rules(&ids, at);
                Ok(RpcReply::Null)
            }
            "alerts" => Ok(RpcReply::Alerts(self.alerts())),
            "alert_reply" => {
                let reply = decode_take(&mut request, "reply")?;
                self.reply(reply, at)?;
                Ok(RpcReply::Null)
            }
            "events" => Ok(RpcReply::Events(decode_take(&mut request, "query")?)),
            "events_clear" => {
                self.state.events.clear();
                Ok(RpcReply::Null)
            }
            "settings" => Ok(RpcReply::Settings),
            "settings_set" => {
                let settings = decode_take(&mut request, "settings")?;
                self.set_settings(settings, at);
                Ok(RpcReply::Settings)
            }
            "baseline" => {
                let apps = decode_take(&mut request, "apps")?;
                self.set_baseline(apps);
                Ok(RpcReply::Null)
            }
            "blocklists" => Ok(RpcReply::Blocklists),
            "blocklist_load" => {
                let id = request.get_mut("id").and_then(|v| match Value::take(v) {
                    Value::String(s) => Some(s),
                    _ => None,
                });
                let source = take_string(&mut request, "source")?;
                let name = take_string(&mut request, "name")?;
                let text = take_string(&mut request, "text")?;
                Ok(RpcReply::Blocklist(self.blocklist_load(
                    id.as_deref(),
                    source,
                    name,
                    text.as_bytes(),
                    at,
                )?))
            }
            "blocklist_error" => {
                let id = take_string(&mut request, "id")?;
                let error = decode_take(&mut request, "error")?;
                self.blocklist_error(&id, error)?;
                Ok(RpcReply::Null)
            }
            "blocklist_set" => {
                let id = take_string(&mut request, "id")?;
                let enabled = decode_take(&mut request, "enabled")?;
                Ok(RpcReply::Blocklist(self.blocklist_set(&id, enabled, at)?))
            }
            "blocklist_remove" => {
                self.blocklist_remove(string(&request, "id")?, at);
                Ok(RpcReply::Null)
            }
            _ => Err(FirewallErrorCode::RuleInvalid),
        }
    }
}
