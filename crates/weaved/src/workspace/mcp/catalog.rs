//! One running MCP server's enumerated tool catalog.
//!
//! The catalog is not a second, hand-maintained MCP schema: it holds the upstream
//! server's own tool objects, already JSON, so `name`, `description`,
//! `inputSchema` and every field this crate has never heard of reach a caller
//! unchanged.
//!
//! Two rules keep it honest:
//!
//! * **It belongs to one process.** A catalog is created when a server is started
//!   and dropped with it, so a stopped, restarted or replaced server can never
//!   answer `mcp.describe` from a previous process's enumeration.
//! * **`tools/list_changed` invalidates, it does not refresh.** The notification
//!   clears the catalog and bumps the generation; the next `mcp.list` enumerates
//!   again. [`Catalog::publish`] refuses to store a snapshot whose enumeration
//!   began before the last invalidation.
//!
//! The generation and the published tools live behind one lock and are only ever
//! read or written together: an invalidation that could be observed between a
//! "generation unchanged" check and the store would let a list response that raced
//! the notification publish stale tools as current.

use std::sync::{Mutex, MutexGuard};

use serde_json::Value;

/// What one server declared about its resources during `initialize`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) struct ResourceCapability {
    /// The server sends `notifications/resources/list_changed`.
    pub list_changed: bool,
    /// The server accepts `resources/subscribe`. Recorded, never used: this client
    /// does not subscribe on a caller's behalf.
    pub subscribe: bool,
}

/// One process's declared resource capability and the generation of its catalogs.
///
/// The capability is a fact about the connection, not about this crate's
/// configuration: a server that never declared `resources` cannot be asked to list
/// or read one, and the answer to that is `mcp_unsupported`, never an empty list.
/// The generation exists so `notifications/resources/list_changed` is observed
/// rather than implied: it is bumped by every invalidation and by nothing else.
#[derive(Debug, Default)]
pub(crate) struct Resources {
    state: Mutex<ResourcesState>,
}

#[derive(Debug, Default)]
struct ResourcesState {
    /// `None` until `initialize` was parsed, and `None` for a server that declared
    /// no `resources` capability at all.
    capability: Option<ResourceCapability>,
    /// Bumped by every `resources/list_changed`.
    generation: u64,
    /// The complete upstream enumeration for the current generation.
    snapshot: Option<ResourceSnapshot>,
}

/// One complete resources and templates enumeration.
#[derive(Debug, Clone)]
pub(crate) struct ResourceSnapshot {
    pub resources: Vec<Value>,
    pub templates: Vec<Value>,
}

impl Resources {
    /// Record what this connection's `initialize` result declared.
    pub(crate) fn declare(&self, capability: Option<ResourceCapability>) {
        self.lock().capability = capability;
    }

    /// What this server declared, or `None` when it declared nothing.
    pub(crate) fn capability(&self) -> Option<ResourceCapability> {
        self.lock().capability
    }

    /// Forget the catalogs because the upstream said they changed.
    pub(crate) fn invalidate(&self) {
        let mut state = self.lock();
        state.generation = state.generation.wrapping_add(1);
        state.snapshot = None;
    }

    /// The generation an answer describes.
    pub(crate) fn generation(&self) -> u64 {
        self.lock().generation
    }

    /// The complete resource enumeration for the current generation.
    pub(crate) fn snapshot(&self) -> Option<ResourceSnapshot> {
        self.lock().snapshot.clone()
    }

    /// Publish one complete enumeration unless a list_changed raced it.
    pub(crate) fn publish(&self, generation: u64, snapshot: ResourceSnapshot) -> bool {
        let mut state = self.lock();
        if state.generation != generation {
            return false;
        }
        state.snapshot = Some(snapshot);
        true
    }

    fn lock(&self) -> MutexGuard<'_, ResourcesState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// One server's enumerated tools and the generation they describe.
#[derive(Debug, Default)]
pub(crate) struct Catalog {
    state: Mutex<CatalogState>,
}

#[derive(Debug, Default)]
struct CatalogState {
    /// Bumped by every invalidation. A snapshot is only published against the
    /// generation its enumeration started at.
    generation: u64,
    /// `None` until a complete enumeration has been published.
    tools: Option<Vec<Value>>,
}

impl Catalog {
    /// The generation an enumeration is about.
    pub(crate) fn generation(&self) -> u64 {
        self.lock().generation
    }

    /// Forget the catalog because the upstream said it changed, or because the
    /// process it described is gone.
    pub(crate) fn invalidate(&self) {
        let mut state = self.lock();
        state.generation += 1;
        state.tools = None;
    }

    /// The published tools, when they still describe the current generation.
    pub(crate) fn snapshot(&self) -> Option<Vec<Value>> {
        self.lock().tools.clone()
    }

    /// Publish `tools` for `generation`, unless the catalog was invalidated while
    /// they were being enumerated.
    ///
    /// Returns whether the snapshot was stored. `false` means the answer is not
    /// fit to describe later and the caller may enumerate again.
    pub(crate) fn publish(&self, generation: u64, tools: &[Value]) -> bool {
        let mut state = self.lock();
        if state.generation != generation {
            return false;
        }
        state.tools = Some(tools.to_vec());
        true
    }

    fn lock(&self) -> MutexGuard<'_, CatalogState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use serde_json::json;

    #[test]
    fn a_resource_capability_is_what_the_server_declared() {
        let resources = Resources::default();
        assert_eq!(
            resources.capability(),
            None,
            "nothing is declared before initialize"
        );
        resources.declare(Some(ResourceCapability {
            list_changed: true,
            subscribe: false,
        }));
        assert_eq!(
            resources.capability(),
            Some(ResourceCapability {
                list_changed: true,
                subscribe: false,
            })
        );
        // A server that declares `resources: {}` can list and read, and says
        // nothing about notifications: both flags default to `false`.
        resources.declare(Some(ResourceCapability::default()));
        assert_eq!(
            resources.capability(),
            Some(ResourceCapability::default()),
            "an empty declaration is still a declaration"
        );
    }

    #[test]
    fn an_invalidation_bumps_the_generation_and_nothing_else_does() {
        let resources = Resources::default();
        let start = resources.generation();
        resources.declare(Some(ResourceCapability::default()));
        assert_eq!(resources.generation(), start, "declaring reads no list");
        resources.invalidate();
        assert_eq!(resources.generation(), start + 1);
    }

    #[test]
    fn a_catalog_starts_empty_and_only_publishes_what_was_enumerated() {
        let catalog = Catalog::default();
        assert_eq!(catalog.snapshot(), None);

        let generation = catalog.generation();
        assert!(catalog.publish(generation, &[json!({ "name": "one" })]));
        assert_eq!(
            catalog.snapshot(),
            Some(vec![json!({ "name": "one" })]),
            "an empty catalog is published too, and is not the same as none"
        );

        catalog.invalidate();
        assert_eq!(catalog.snapshot(), None);
        assert_eq!(
            catalog.generation(),
            generation + 1,
            "an invalidation is observable to an enumeration that already started"
        );
    }

    #[test]
    fn a_snapshot_started_before_an_invalidation_is_never_published() {
        let catalog = Catalog::default();
        let stale = catalog.generation();
        catalog.invalidate();

        assert!(
            !catalog.publish(stale, &[json!({ "name": "stale" })]),
            "a list response that raced the notification must not resurrect its tools"
        );
        assert_eq!(catalog.snapshot(), None);
        assert!(catalog.publish(catalog.generation(), &[]));
        assert_eq!(catalog.snapshot(), Some(Vec::new()));
    }

    #[test]
    fn an_invalidation_between_generation_and_publish_is_still_observed() {
        let catalog = Catalog::default();
        // The shape a caller uses: read the generation, enumerate, publish. The
        // invalidation here lands between the read and the publish, exactly the
        // interleaving the generation is for.
        let generation = catalog.generation();
        catalog.invalidate();
        assert!(!catalog.publish(generation, &[json!({ "name": "raced" })]));
        assert_eq!(catalog.snapshot(), None);
    }
}
