//! Node-owned reload admissions. A conflict is either already admitted and
//! visible to the preview, or refused before reaching a resource in transition.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};

use serde_json::json;
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::rpc::reload::{
  REASON_RELOAD_BUSY, REASON_RELOAD_UNTRACKED_USAGE, ReloadAffectedAgent, ReloadComponent,
  ReloadImpact, ReloadImpactComponent,
};
use tokio::sync::watch;

use super::Registry;
use crate::sync::lock;

/// An Agent dispatch identity on one authenticated link. A resource holds a
/// weak reference, so link loss and Agent release invalidate past use.
#[derive(Debug)]
pub(crate) struct Consumer {
  name: String,
  id: u64,
  released: AtomicBool,
}

pub(crate) fn instance_id() -> u64 {
  static NEXT: AtomicU64 = AtomicU64::new(1);
  NEXT.fetch_add(1, Ordering::Relaxed)
}

impl Consumer {
  pub(super) fn name(&self) -> &str {
    &self.name
  }

  pub(super) fn id(&self) -> u64 {
    self.id
  }

  pub(super) fn live(&self) -> bool {
    !self.released.load(Ordering::Acquire)
  }
}

#[derive(Debug, Default)]
pub(crate) struct Consumers(Mutex<BTreeMap<String, Arc<Consumer>>>);

impl Consumers {
  pub(crate) fn identify(&self, agent: Option<&str>) -> Arc<Consumer> {
    // Unlabelled users still have a link lifetime, but may never vote.
    let agent = agent.unwrap_or_default();
    let mut users = lock(&self.0);
    if let Some(owner) = users.get(agent) {
      return Arc::clone(owner);
    }
    let owner = Arc::new(Consumer {
      name: agent.to_owned(),
      id: instance_id(),
      released: AtomicBool::new(false),
    });
    users.insert(agent.to_owned(), Arc::clone(&owner));
    owner
  }

  pub(crate) fn release(&self, agent: &str) {
    if let Some(user) = lock(&self.0).remove(agent) {
      user.released.store(true, Ordering::Release);
    }
  }

  pub(crate) fn clear(&self) {
    for user in std::mem::take(&mut *lock(&self.0)).into_values() {
      user.released.store(true, Ordering::Release);
    }
  }
}

/// Dependencies on a specific live instance (not on a name in the catalog).
#[derive(Debug, Default)]
pub(crate) struct Dependents(Mutex<BTreeMap<Option<String>, Weak<Consumer>>>);

impl Dependents {
  pub(crate) fn retain(&self, caller: Option<&Arc<Consumer>>) {
    let mut users = lock(&self.0);
    users.retain(|name, reference| {
      name.is_none() || reference.upgrade().is_some_and(|user| user.live())
    });
    if caller.is_some_and(|user| !user.live()) {
      return;
    }
    let key = caller.map(|user| user.name.clone());
    users.insert(key, caller.map_or_else(Weak::new, Arc::downgrade));
  }

  pub(super) fn observe(
    &self,
    view: &mut View,
    resource: Resource,
    generation: u64,
  ) -> Result<(), ProtocolError> {
    let users = lock(&self.0);
    for (name, reference) in users.iter() {
      if name.is_none() {
        view.uses(&resource, None, Dependency::Retained)?;
      } else if let Some(user) = reference.upgrade().filter(|user| user.live()) {
        view.uses(&resource, Some(&user), Dependency::Retained)?;
      }
    }
    view.service_generations.insert(resource, generation);
    Ok(())
  }

  pub(crate) fn is_held(&self) -> bool {
    lock(&self.0).iter().any(|(name, reference)| {
      name.is_none() || reference.upgrade().is_some_and(|user| user.live())
    })
  }
}

/// A replacement/query of one service, a caller's persistent shell, or a
/// legacy workspace replacement. Missing service name means the whole family.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) struct Resource {
  pub(crate) component: ReloadComponent,
  pub(crate) name: Option<String>,
}

impl Resource {
  pub(crate) fn new(component: ReloadComponent, name: Option<&str>) -> Self {
    Self {
      component,
      name: name.map(str::to_owned),
    }
  }

  fn overlaps(&self, other: &Self) -> bool {
    self.component == ReloadComponent::All
      || other.component == ReloadComponent::All
      || (self.component == other.component
        && (self.name.is_none() || other.name.is_none() || self.name == other.name))
  }

  fn impact(&self, generation: Option<String>) -> Option<ReloadImpact> {
    let component = match self.component {
      ReloadComponent::All => return None,
      ReloadComponent::Mcp => ReloadImpactComponent::Mcp,
      ReloadComponent::Lsp => ReloadImpactComponent::Lsp,
      ReloadComponent::Shell => ReloadImpactComponent::Shell,
    };
    Some(ReloadImpact {
      component,
      server: (component != ReloadImpactComponent::Shell)
        .then(|| self.name.clone())
        .flatten(),
      generation,
    })
  }
}

/// One registration's (or the node's) admission state. A fence is a short
/// state transition, never a held lock across process work or an approval.
#[derive(Debug)]
pub(crate) struct Gate {
  state: Mutex<State>,
  salt: uuid::Uuid,
  changed: watch::Sender<()>,
}

#[derive(Debug, Default)]
struct State {
  next: u64,
  uses: BTreeMap<u64, Occupancy>,
  preparations: BTreeMap<u64, Vec<Resource>>,
  switches: BTreeMap<u64, Vec<Resource>>,
  last_switch: BTreeMap<Resource, u64>,
}

#[derive(Debug)]
struct Occupancy {
  resource: Resource,
  agent: Option<Arc<Consumer>>,
  kind: Kind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Kind {
  /// One query/turn that must be allowed to finish without a restart.
  Active,
  /// A resident idle (or running) Shell with state to lose. Does not need to drain.
  Resident,
  /// An internal operation that must settle but does not constitute a vote.
  Internal,
  /// A legacy lifecycle RPC that might replace the selected instance.
  Mutation,
}

impl Default for Gate {
  fn default() -> Self {
    Self {
      state: Mutex::default(),
      salt: uuid::Uuid::new_v4(),
      changed: watch::channel(()).0,
    }
  }
}

#[derive(Debug)]
pub(crate) struct Use {
  gate: Arc<Gate>,
  id: u64,
}

impl Use {
  fn switched(&self) {
    let mut state = lock(&self.gate.state);
    let resource = state.uses[&self.id].resource.clone();
    let version = state.advance();
    state.record_switch(&[resource], version);
  }
}

impl Drop for Use {
  fn drop(&mut self) {
    lock(&self.gate.state).uses.remove(&self.id);
    self.gate.changed.send_replace(());
  }
}

/// Owns one approved preparation without excluding ordinary resource users.
pub(super) struct Preparation {
  gate: Arc<Gate>,
  id: u64,
}

impl Drop for Preparation {
  fn drop(&mut self) {
    lock(&self.gate.state).preparations.remove(&self.id);
  }
}

pub(super) struct Fence {
  gate: Arc<Gate>,
  id: u64,
}

impl Fence {
  pub(super) fn restrict(&self, selection: Vec<Resource>) {
    *lock(&self.gate.state)
      .switches
      .get_mut(&self.id)
      .expect("fence owns its selection") = selection;
    self.gate.changed.send_replace(());
  }

  pub(super) fn finish(&self, component: ReloadComponent, name: Option<&str>) {
    lock(&self.gate.state)
      .switches
      .get_mut(&self.id)
      .expect("fence owns its selection")
      .retain(|resource| resource.component != component || resource.name.as_deref() != name);
    self.gate.changed.send_replace(());
  }
}

impl Drop for Fence {
  fn drop(&mut self) {
    lock(&self.gate.state).switches.remove(&self.id);
    self.gate.changed.send_replace(());
  }
}

fn overlaps(selection: &[Resource], resource: &Resource) -> bool {
  selection.iter().any(|entry| entry.overlaps(resource))
}

impl Gate {
  pub(super) fn salt(&self) -> &[u8] {
    self.salt.as_bytes()
  }

  pub(crate) fn stamp(&self) -> u64 {
    lock(&self.state).next
  }

  pub(crate) fn enter(
    self: &Arc<Self>,
    resource: Resource,
    agent: Option<Arc<Consumer>>,
    kind: Kind,
    pinned: Option<u64>,
  ) -> Result<Use, ProtocolError> {
    let mut state = lock(&self.state);
    if state
      .switches
      .values()
      .any(|selection| overlaps(selection, &resource))
    {
      return Err(busy());
    }
    if pinned.is_some_and(|stamp| {
      state
        .last_switch
        .iter()
        .any(|(changed, version)| *version > stamp && changed.overlaps(&resource))
    }) {
      return Err(super::reload::revision_changed());
    }
    let id = state.advance();
    if kind == Kind::Mutation {
      state.record_switch(std::slice::from_ref(&resource), id);
    }
    state.uses.insert(
      id,
      Occupancy {
        resource,
        agent,
        kind,
      },
    );
    Ok(Use {
      gate: Arc::clone(self),
      id,
    })
  }

  /// Ordinary workspace work can run through a selective reload, but must
  /// never begin against a binding being replaced in full.
  pub(super) fn allows_work(&self) -> Result<(), ProtocolError> {
    if lock(&self.state)
      .switches
      .values()
      .flatten()
      .any(|r| r.component == ReloadComponent::All)
    {
      return Err(busy());
    }
    Ok(())
  }

  pub(super) fn prepare(
    self: &Arc<Self>,
    selection: &[Resource],
  ) -> Result<Preparation, ProtocolError> {
    let mut state = lock(&self.state);
    if state
      .preparations
      .values()
      .chain(state.switches.values())
      .flatten()
      .any(|r| overlaps(selection, r))
    {
      return Err(busy());
    }
    let id = state.advance();
    state.preparations.insert(id, selection.to_vec());
    Ok(Preparation {
      gate: Arc::clone(self),
      id,
    })
  }

  pub(super) fn subscribe(&self) -> watch::Receiver<()> {
    self.changed.subscribe()
  }

  pub(super) fn inspect<T>(
    self: &Arc<Self>,
    selection: &[Resource],
    caller: &str,
    inspect: impl FnOnce(&mut View) -> Result<(T, bool), ProtocolError>,
  ) -> Result<(T, Option<Fence>), ProtocolError> {
    let mut state = lock(&self.state);
    if state
      .switches
      .values()
      .flatten()
      .any(|r| overlaps(selection, r))
    {
      return Err(busy());
    }
    let mut view = View {
      caller,
      affected: BTreeMap::new(),
      service_generations: BTreeMap::new(),
      incarnations: BTreeSet::new(),
      active: false,
      residents: Vec::new(),
      versions: Vec::new(),
    };
    for (id, held) in &state.uses {
      if !overlaps(selection, &held.resource) {
        continue;
      }
      let resident = held.kind == Kind::Resident;
      if matches!(held.kind, Kind::Active | Kind::Resident) {
        let dependency = if resident {
          Dependency::Resident(*id)
        } else {
          Dependency::Active
        };
        view.uses(&held.resource, held.agent.as_deref(), dependency)?;
      }
      if resident {
        view.residents.push(*id);
      } else {
        view.active = true;
      }
    }
    for (entry, version) in &state.last_switch {
      if overlaps(selection, entry) {
        view.versions.push(*version);
      }
    }
    let (result, accept) = inspect(&mut view)?;
    let fence = accept.then(|| {
      let id = state.advance();
      state.record_switch(selection, id);
      state.switches.insert(id, selection.to_vec());
      Fence {
        gate: Arc::clone(self),
        id,
      }
    });
    Ok((result, fence))
  }
}

impl State {
  fn advance(&mut self) -> u64 {
    self.next += 1;
    self.next
  }

  fn record_switch(&mut self, selection: &[Resource], id: u64) {
    self.last_switch.retain(|r, _| {
      !selection.iter().any(|s| {
        s.overlaps(r) && (s.component == ReloadComponent::All || s.name.is_none() || s == r)
      })
    });
    for resource in selection {
      self.last_switch.insert(resource.clone(), id);
    }
  }
}

#[derive(Default)]
struct Impact {
  retained: bool,
  residents: Vec<u64>,
}

enum Dependency {
  Active,
  Retained,
  Resident(u64),
}

pub(super) struct View<'a> {
  caller: &'a str,
  affected: BTreeMap<String, BTreeMap<Resource, Impact>>,
  service_generations: BTreeMap<Resource, u64>,
  pub(super) incarnations: BTreeSet<u64>,
  pub(super) active: bool,
  pub(super) residents: Vec<u64>,
  pub(super) versions: Vec<u64>,
}

impl View<'_> {
  fn uses(
    &mut self,
    resource: &Resource,
    actor: Option<&Consumer>,
    dependency: Dependency,
  ) -> Result<(), ProtocolError> {
    if resource.component == ReloadComponent::All {
      return Ok(());
    }
    let actor = actor
      .filter(|user| !user.live() || !user.name().is_empty())
      .ok_or_else(|| {
        ProtocolError::new(
          ErrorCode::PreconditionFailed,
          "a selected resource has an unlabelled user",
        )
        .with_data(
          json!({"reason": REASON_RELOAD_UNTRACKED_USAGE, "impact": resource.impact(None)}),
        )
      })?;
    if actor.live() && actor.name() != self.caller {
      let impact = self
        .affected
        .entry(actor.name().to_owned())
        .or_default()
        .entry(resource.clone())
        .or_default();
      if !matches!(dependency, Dependency::Active) {
        self.incarnations.insert(actor.id());
        impact.retained = true;
      }
      if let Dependency::Resident(id) = dependency {
        impact.residents.push(id);
      }
    }
    Ok(())
  }

  pub(super) fn affected(
    &mut self,
    mut retained: impl FnMut(&str, &ReloadImpact),
  ) -> Vec<ReloadAffectedAgent> {
    std::mem::take(&mut self.affected)
      .into_iter()
      .map(|(agent, impacts)| {
        let impacts = impacts
          .into_iter()
          .filter_map(|(resource, usage)| {
            let generation = self
              .service_generations
              .get(&resource)
              .map(u64::to_string)
              .or_else(|| resident_generation(&usage.residents));
            let impact = resource.impact(generation)?;
            if usage.retained {
              retained(&agent, &impact);
            }
            Some(impact)
          })
          .collect();
        ReloadAffectedAgent { agent, impacts }
      })
      .collect()
  }
}

fn resident_generation(residents: &[u64]) -> Option<String> {
  let (first, rest) = residents.split_first()?;
  let mut generation = first.to_string();
  for id in rest {
    let _ = write!(generation, ":{id}");
  }
  Some(generation)
}

pub(crate) fn busy() -> ProtocolError {
  ProtocolError::new(
    ErrorCode::PreconditionFailed,
    "the selected resource is switching or has work that must drain",
  )
  .with_data(json!({"reason": REASON_RELOAD_BUSY}))
}

/// Carry the admitted registration and caller to service methods, rather than
/// using a recent request or document path as a substitute for ownership.
/// Blocking workers deliberately inherit the same Arc and keep its claims alive
/// if their response is withdrawn before the worker ends.
pub(crate) struct Call {
  registry: Arc<Registry>,
  pub(crate) agent: Option<Arc<Consumer>>,
  target: Option<String>,
  pinned: Mutex<Option<Pinned>>,
  claims: Mutex<BTreeMap<(Option<String>, Resource), Use>>,
}

struct Pinned {
  target: Option<String>,
  gate: Arc<Gate>,
  stamp: u64,
}

tokio::task_local! {
  static CALL: Arc<Call>;
}

impl Call {
  pub(crate) fn new(
    registry: Arc<Registry>,
    target: Option<&str>,
    agent: Option<Arc<Consumer>>,
  ) -> Arc<Self> {
    let pinned = registry.usage(target).ok().map(|gate| {
      let stamp = gate.stamp();
      Pinned {
        target: target.map(str::to_owned),
        gate,
        stamp,
      }
    });
    Arc::new(Self {
      registry,
      agent,
      target: target.map(str::to_owned),
      pinned: Mutex::new(pinned),
      claims: Mutex::default(),
    })
  }

  pub(crate) async fn run<T>(self: Arc<Self>, work: impl Future<Output = T>) -> T {
    CALL.scope(self, work).await
  }

  pub(crate) fn get() -> Option<Arc<Self>> {
    CALL.try_with(Arc::clone).ok()
  }

  pub(crate) fn pin_workspace(&self, name: &str) -> Result<(), ProtocolError> {
    if self.target.is_none() {
      let gate = self.registry.usage(Some(name))?;
      let stamp = gate.stamp();
      *lock(&self.pinned) = Some(Pinned {
        target: Some(name.to_owned()),
        gate,
        stamp,
      });
    }
    Ok(())
  }

  pub(crate) fn claim(
    &self,
    target: Option<&str>,
    resource: Resource,
    kind: Kind,
  ) -> Result<(), ProtocolError> {
    let gate = self.registry.usage(target)?;
    self.claim_in(target, &gate, resource, kind)
  }

  pub(super) fn claim_in(
    &self,
    target: Option<&str>,
    gate: &Arc<Gate>,
    resource: Resource,
    kind: Kind,
  ) -> Result<(), ProtocolError> {
    let key = (target.map(str::to_owned), resource);
    let mut claims = lock(&self.claims);
    if claims.contains_key(&key) {
      return Ok(());
    }
    let stamp = match &*lock(&self.pinned) {
      Some(pinned) if target == pinned.target.as_deref() => {
        if !Arc::ptr_eq(&pinned.gate, gate) {
          return Err(super::reload::revision_changed());
        }
        Some(pinned.stamp)
      }
      _ => None,
    };
    let guard = gate.enter(key.1.clone(), self.agent.clone(), kind, stamp)?;
    claims.insert(key, guard);
    Ok(())
  }

  pub(crate) fn switched(&self, target: Option<&str>, resource: Resource) {
    if let Some(claim) = lock(&self.claims).get(&(target.map(str::to_owned), resource)) {
      claim.switched();
    }
  }
}

pub(crate) fn blocking<T: Send + 'static>(
  work: impl FnOnce() -> T + Send + 'static,
) -> tokio::task::JoinHandle<T> {
  let caller = Call::get();
  tokio::task::spawn_blocking(move || match caller {
    Some(caller) => CALL.sync_scope(caller, work),
    None => work(),
  })
}
