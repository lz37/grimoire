//! One directory watcher per node. Its callback only marks affected bindings;
//! parsing, including the post-subscription read, happens off the notify thread.
//! A binding never holds service handles or resolves environment placeholders.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{SyncSender, sync_channel};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use sigil_protocol::error::ProtocolError;
use sigil_protocol::rpc::workspace::{
  ConfigChange, ConfigChangeFamily as Family, ConfigChangeKind as Kind,
};

use super::{
  EnvironmentSource, LspServer, McpServer, McpWorkspace, NodeMcp, Registration, Registry,
  Workspace, WorkspaceState, attunement, descriptor, lsp, mcp, stale_registration, unknown,
};
use crate::config::Config;
use crate::notices::Notices;
use crate::sync::lock;

const BATCH: Duration = Duration::from_millis(75);

type Directories = BTreeMap<PathBuf, Vec<Arc<Binding>>>;

pub(super) struct WatchSet {
  watcher: Mutex<Option<RecommendedWatcher>>,
  directories: Arc<Mutex<Directories>>,
  wake: SyncSender<()>,
  notices: Arc<Notices>,
}

impl std::fmt::Debug for WatchSet {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.debug_struct("WatchSet")
      .field("directories", &lock(&self.directories).len())
      .finish()
  }
}

struct Binding {
  workspace: Option<String>,
  registration: u64,
  file: PathBuf,
  environment: EnvironmentSource,
  dirty: AtomicBool,
  failed: AtomicBool,
  retracted: AtomicBool,
  // Serializes a status repair with a filesystem observation, never with
  // unrelated scopes. No registry writer takes this lock.
  seen: Mutex<Option<Observation>>,
}

#[derive(PartialEq, Eq)]
struct Observation {
  mcp: Option<Vec<McpServer>>,
  lsp: Option<lsp::Declarations>,
  environment: Option<attunement::Inputs>,
  changes: Vec<ConfigChange>,
}

type Pending = Option<Vec<ConfigChange>>;

#[derive(Clone, Copy)]
enum Applied<'a> {
  Workspace(&'a Workspace),
  Node(&'a NodeMcp),
}

fn fact(family: Family, kind: Kind, server: Option<&str>) -> ConfigChange {
  ConfigChange {
    family,
    kind,
    server: server.map(str::to_owned),
  }
}

// Both parsers return normalized entries in name order. Merge the two lists
// without cloning server definitions or including them in the wire payload.
fn compare<T: Eq>(
  changes: &mut Vec<ConfigChange>,
  family: Family,
  applied: &[T],
  observed: Option<&[T]>,
  name: impl Fn(&T) -> &str,
  disabled: impl Fn(&T) -> bool,
  suppressed: impl Fn(&str) -> bool,
) {
  let Some(observed) = observed else {
    changes.push(fact(family, Kind::Invalid, None));
    return;
  };
  let mut before = applied.iter().peekable();
  let mut after = observed.iter().peekable();
  while let Some(old) = before.peek().copied() {
    let next = after.peek().copied();
    let key = name(old);
    if let Some(new) = next
      && name(new) < key
    {
      changes.push(fact(family, Kind::Added, Some(name(new))));
      after.next();
      continue;
    }
    before.next();
    let kind = if let Some(new) = next
      && name(new) == key
    {
      after.next();
      if old == new {
        continue;
      }
      if disabled(new) && !disabled(old) {
        Kind::Disabled
      } else {
        Kind::Modified
      }
    } else if suppressed(key) {
      Kind::Disabled
    } else {
      Kind::Removed
    };
    changes.push(fact(family, kind, Some(key)));
  }
  changes.extend(after.map(|new| fact(family, Kind::Added, Some(name(new)))));
}

/// Report the project environment files that differ from the applied export.
/// Each file is named in `server`, so an edit, addition or removal of one
/// config file is visible without treating it as an MCP/LSP server change.
fn compare_environment(
  changes: &mut Vec<ConfigChange>,
  applied: &attunement::Inputs,
  observed: Option<&attunement::Inputs>,
) {
  let Some(observed) = observed else {
    changes.push(fact(Family::Environment, Kind::Invalid, None));
    return;
  };
  for (name, before) in applied {
    let Some((_, after)) = observed.iter().find(|(other, _)| other == name) else {
      if before.is_some() {
        changes.push(fact(Family::Environment, Kind::Removed, Some(name)));
      }
      continue;
    };
    let kind = match (before, after) {
      (None, None) => continue,
      (None, Some(_)) => Kind::Added,
      (Some(_), None) => Kind::Removed,
      (Some(left), Some(right)) if left == right => continue,
      (Some(_), Some(_)) => Kind::Modified,
    };
    changes.push(fact(Family::Environment, kind, Some(name)));
  }
  for (name, after) in observed {
    if after.is_some() && !applied.iter().any(|(other, _)| other == name) {
      changes.push(fact(Family::Environment, Kind::Added, Some(name)));
    }
  }
}

impl Binding {
  fn matches(&self, path: &Path) -> bool {
    if path == self.file {
      return true;
    }
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
      return false;
    };
    self.workspace.is_some()
      && (name == ".lsp.json" || attunement::watch_files(self.environment).contains(&name))
  }

  // Serialize observations of one binding. File I/O never holds the registry
  // lock. Only after parsing do we read the applied configuration, publish the
  // diff and project the caller's view under the same read guard.
  fn refresh<R>(
    &self,
    registry: &Registry,
    notices: &Notices,
    capture: impl FnOnce(Applied<'_>, &[ConfigChange]) -> R,
  ) -> Option<R> {
    let mut previous = lock(&self.seen);
    let root = self.file.parent().expect("a watched file has a parent");
    let mut observation = Observation {
      mcp: if self.workspace.is_some() {
        mcp::config::observe(root).ok()
      } else {
        Config::node_mcp_from_file_passive(&self.file).ok()
      },
      lsp: self
        .workspace
        .as_ref()
        .and_then(|_| lsp::observe(root).ok()),
      environment: self
        .workspace
        .as_ref()
        .map(|_| attunement::inputs(root, self.environment)),
      changes: Vec::new(),
    };
    let publish = |applied: Applied<'_>| {
      let mcp = match applied {
        Applied::Workspace(ws) => &ws.mcp,
        Applied::Node(node) => &node.servers,
      };
      let changes = &mut observation.changes;
      compare(
        changes,
        Family::Mcp,
        mcp,
        observation.mcp.as_deref(),
        |s| &s.name,
        |s| !s.enabled,
        |_| false,
      );
      if let Applied::Workspace(ws) = applied {
        let declared = observation.lsp.as_ref();
        compare(
          changes,
          Family::Lsp,
          &ws.lsp,
          declared.map(|d| d.servers.as_slice()),
          |s| &s.name,
          |_| false,
          |name| declared.is_some_and(|d| d.disabled.contains(name)),
        );
        compare_environment(
          changes,
          ws.environment.inputs(),
          observation.environment.as_ref(),
        );
      }
      if self.failed.load(Ordering::Acquire) {
        changes.push(fact(Family::Mcp, Kind::WatchFailed, None));
        if self.workspace.is_some() {
          changes.push(fact(Family::Lsp, Kind::WatchFailed, None));
          if !attunement::watch_files(self.environment).is_empty() {
            changes.push(fact(Family::Environment, Kind::WatchFailed, None));
          }
        }
      }
      if self.retracted.swap(false, Ordering::AcqRel) || previous.as_ref() != Some(&observation) {
        notices.config(self.workspace.as_deref(), &observation.changes);
      }
      let value = capture(applied, &observation.changes);
      *previous = Some(observation);
      value
    };
    if let Some(name) = self.workspace.as_deref() {
      let guard = registry.read();
      let ws = guard.get(name)?;
      if ws.registration != self.registration || !matches!(ws.state, WorkspaceState::Open { .. }) {
        return None;
      }
      Some(publish(Applied::Workspace(ws)))
    } else {
      Some(publish(Applied::Node(&registry.node_read())))
    }
  }
}

impl WatchSet {
  fn binding(&self, root: &Path, name: Option<&str>, registration: u64) -> Option<Arc<Binding>> {
    lock(&self.directories)
      .get(root)?
      .iter()
      .find(|b| b.workspace.as_deref() == name && b.registration == registration)
      .cloned()
  }

  fn new(registry: Weak<Registry>, notices: Arc<Notices>) -> Self {
    let directories = Arc::new(Mutex::new(Directories::new()));
    let (wake, rx) = sync_channel(1);
    let routes = Arc::clone(&directories);
    let hub = Arc::clone(&notices);
    let worker = std::thread::Builder::new()
      .name("config-watch".into())
      .spawn(move || {
        while rx.recv().is_ok() {
          std::thread::sleep(BATCH);
          let batch: Vec<_> = lock(&routes)
            .values()
            .flatten()
            .filter(|binding| binding.dirty.swap(false, Ordering::AcqRel))
            .cloned()
            .collect();
          for binding in batch {
            let Some(registry) = registry.upgrade() else {
              return;
            };
            binding.refresh(&registry, &hub, |_, _| ());
          }
        }
      });
    let routes = Arc::clone(&directories);
    let signal = wake.clone();
    let watcher = worker.ok().and_then(|_| {
      notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
        let mut marked = false;
        match event {
          Ok(event) if !event.need_rescan() => {
            if matches!(event.kind, EventKind::Access(_)) {
              return;
            }
            let routes = lock(&routes);
            for path in &event.paths {
              if let Some(entries) = path.parent().and_then(|parent| routes.get(parent)) {
                for binding in entries.iter().filter(|binding| binding.matches(path)) {
                  binding.dirty.store(true, Ordering::Release);
                  marked = true;
                }
              }
              if let Some(entries) = routes.get(path)
                && matches!(
                  event.kind,
                  EventKind::Remove(_) | EventKind::Modify(notify::event::ModifyKind::Name(_))
                )
              {
                for binding in entries {
                  binding.fail();
                  marked = true;
                }
              }
            }
          }
          _ => {
            for binding in lock(&routes).values().flatten() {
              binding.fail();
              marked = true;
            }
          }
        }
        if marked {
          let _ = signal.try_send(());
        }
      })
      .ok()
    });
    Self {
      watcher: Mutex::new(watcher),
      directories,
      wake,
      notices,
    }
  }

  pub(super) fn subscribe(
    &self,
    workspace: Option<&str>,
    registration: u64,
    file: PathBuf,
    environment: EnvironmentSource,
  ) {
    let root = file
      .parent()
      .expect("a watched file has a parent")
      .to_path_buf();
    let mut watcher = lock(&self.watcher);
    let existing = lock(&self.directories)
      .get(&root)
      .map(|bindings| bindings.iter().any(|b| b.failed.load(Ordering::Acquire)));
    // Never hold the callback's routing lock while waiting on the OS watcher.
    let failed = existing.unwrap_or_else(|| {
      !watcher
        .as_mut()
        .is_some_and(|w| w.watch(&root, RecursiveMode::NonRecursive).is_ok())
    });
    let binding = Arc::new(Binding {
      workspace: workspace.map(str::to_owned),
      registration,
      file,
      environment,
      dirty: AtomicBool::new(true),
      failed: AtomicBool::new(failed),
      retracted: AtomicBool::new(false),
      seen: Mutex::new(None),
    });
    lock(&self.directories)
      .entry(root)
      .or_default()
      .push(binding);
    if failed {
      let mut changes = vec![fact(Family::Mcp, Kind::WatchFailed, None)];
      if workspace.is_some() {
        changes.push(fact(Family::Lsp, Kind::WatchFailed, None));
        if !attunement::watch_files(environment).is_empty() {
          changes.push(fact(Family::Environment, Kind::WatchFailed, None));
        }
      }
      self.notices.config(workspace, &changes);
    }
    // Even an empty registration needs a read after installation to close the gap.
    let _ = self.wake.try_send(());
  }

  pub(super) fn remove(&self, name: &str, root: &Path) {
    let mut watcher = lock(&self.watcher);
    let mut directories = lock(&self.directories);
    let Some(bindings) = directories.get_mut(root) else {
      return;
    };
    bindings.retain(|b| b.workspace.as_deref() != Some(name));
    self.notices.config(Some(name), &[]);
    if bindings.is_empty() {
      directories.remove(root);
      drop(directories);
      if let Some(watcher) = watcher.as_mut() {
        let _ = watcher.unwatch(root);
      }
    }
  }

  pub(super) fn changed(&self, workspace: Option<&str>, root: &Path) {
    if let Some(binding) = lock(&self.directories).get(root).and_then(|bindings| {
      bindings
        .iter()
        .find(|b| b.workspace.as_deref() == workspace)
    }) {
      if self.notices.retract_config(workspace) {
        binding.retracted.store(true, Ordering::Release);
      }
      binding.dirty.store(true, Ordering::Release);
      let _ = self.wake.try_send(());
    }
  }
}

impl Binding {
  fn fail(&self) {
    self.failed.store(true, Ordering::Release);
    self.dirty.store(true, Ordering::Release);
  }
}

impl Registry {
  pub(crate) fn watch(self: &Arc<Self>, notices: Arc<Notices>) {
    let watches = self
      .watches
      .get_or_init(|| WatchSet::new(Arc::downgrade(self), notices));
    if let Some(file) = &self.node_read().source {
      watches.subscribe(None, 0, file.clone(), EnvironmentSource::Native);
    }
  }

  fn workspace_snapshot<R>(
    &self,
    name: &str,
    family: Option<Family>,
    view: impl FnOnce(&Workspace) -> R,
  ) -> Result<(R, Pending), ProtocolError> {
    let (watches, binding) = {
      let guard = self.read();
      let ws = guard.get(name).ok_or_else(|| unknown(name, &guard))?;
      let Some(watches) = self.watches.get() else {
        return Ok((view(ws), None));
      };
      let Some(binding) = watches.binding(&ws.path, Some(name), ws.registration) else {
        return Ok((view(ws), None));
      };
      (watches, binding)
    };
    binding
      .refresh(self, &watches.notices, |applied, changes| {
        let Applied::Workspace(ws) = applied else {
          unreachable!("workspace binding")
        };
        let pending: Vec<_> = changes
          .iter()
          .filter(|c| family.is_none_or(|f| c.family == f))
          .cloned()
          .collect();
        (view(ws), (!pending.is_empty()).then_some(pending))
      })
      .ok_or_else(|| stale_registration(name))
  }

  pub(crate) fn status_snapshot(
    &self,
    name: &str,
    family: Option<Family>,
  ) -> Result<(Registration, Pending), ProtocolError> {
    self.workspace_snapshot(name, family, |ws| Registration {
      id: ws.registration,
      info: ws.info(name),
    })
  }

  pub(super) fn lsp_snapshot(
    &self,
    name: &str,
  ) -> Result<(Vec<LspServer>, Pending), ProtocolError> {
    self.workspace_snapshot(name, Some(Family::Lsp), |ws| ws.lsp.clone())
  }

  pub(super) fn mcp_snapshot(
    &self,
    name: Option<&str>,
  ) -> Result<(McpWorkspace, Pending), ProtocolError> {
    if let Some(name) = name {
      return self.workspace_snapshot(name, Some(Family::Mcp), |ws| ws.mcp_workspace(name));
    }
    let Some(watches) = self.watches.get() else {
      return Ok((self.node_mcp(), None));
    };
    let Some(binding) = watches.binding(&self.node_read().root, None, 0) else {
      return Ok((self.node_mcp(), None));
    };
    // Unlike workspace registrations, the node binding cannot retire.
    Ok(
      binding
        .refresh(self, &watches.notices, |applied, changes| {
          let Applied::Node(node) = applied else {
            unreachable!("node binding")
          };
          (
            descriptor(node),
            (!changes.is_empty()).then(|| changes.to_vec()),
          )
        })
        .expect("node scope lives for the lifetime of the registry"),
    )
  }
}

#[cfg(test)]
mod tests;
