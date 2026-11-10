//! The method registry every request is routed through.
//!
//! There is no authorization decision left to make: the node trusts the model,
//! so a request is admitted by naming a method this build dispatches. What the
//! table still owns is routing — a method is either answered inline by
//! [`crate::exec::execute`] or streamed by [`crate::exec::stream`], and the
//! `streaming` flag is how the dispatcher tells them apart. A method that is not
//! registered is answered `method_unknown` here rather than falling through to a
//! handler.
//!
//! [`sigil_protocol::METHODS`] lists exactly the same names; the drift test below
//! keeps the two from separating, so a method added to the protocol without a
//! row here fails a test instead of reaching production as `method_unknown`.

use sigil_protocol::{
    METHOD_FS_DELETE, METHOD_FS_EDIT, METHOD_FS_IMAGE, METHOD_FS_LIST, METHOD_FS_READ,
    METHOD_FS_STAT, METHOD_FS_WRITE, METHOD_JOB_GET, METHOD_JOB_KILL, METHOD_JOB_LIST,
    METHOD_LSP_DEFINITION, METHOD_LSP_DIAGNOSTICS, METHOD_LSP_HOVER, METHOD_LSP_REFERENCES,
    METHOD_MCP_CALL, METHOD_MCP_DESCRIBE, METHOD_MCP_LIST, METHOD_MCP_RESOURCE,
    METHOD_MCP_RESOURCES, METHOD_MCP_RESTART, METHOD_MCP_START, METHOD_MCP_STOP,
    METHOD_NODE_DESCRIBE, METHOD_NODE_PING, METHOD_RESULT_LIST, METHOD_RESULT_READ,
    METHOD_RESULT_RELEASE, METHOD_SEARCH_GLOB, METHOD_SEARCH_GREP, METHOD_SHELL_RUN,
    METHOD_SHELL_START, METHOD_WORKSPACE_CLOSE, METHOD_WORKSPACE_LIST, METHOD_WORKSPACE_OPEN,
    METHOD_WORKSPACE_RELOAD, METHOD_WORKSPACE_STATUS, ProtocolError, REASON_METHOD_UNKNOWN,
};

/// How one method reaches its handler.
pub struct MethodPolicy {
    /// The method streams events and owns its own deadline and cleanup, so it is
    /// dispatched by [`crate::exec::stream`] rather than inline.
    pub streaming: bool,
}

/// Every method this node dispatches, and how.
///
/// This table is the only entry into dispatch: a method that is missing here is
/// answered `method_unknown`.
pub static POLICIES: &[(&str, MethodPolicy)] = &[
    (METHOD_NODE_PING, MethodPolicy { streaming: false }),
    (METHOD_NODE_DESCRIBE, MethodPolicy { streaming: false }),
    (METHOD_FS_STAT, MethodPolicy { streaming: false }),
    (METHOD_FS_LIST, MethodPolicy { streaming: false }),
    (METHOD_FS_READ, MethodPolicy { streaming: false }),
    (METHOD_FS_WRITE, MethodPolicy { streaming: false }),
    (METHOD_FS_EDIT, MethodPolicy { streaming: false }),
    (METHOD_FS_DELETE, MethodPolicy { streaming: false }),
    (METHOD_FS_IMAGE, MethodPolicy { streaming: true }),
    (METHOD_SHELL_RUN, MethodPolicy { streaming: true }),
    (METHOD_SHELL_START, MethodPolicy { streaming: true }),
    (METHOD_JOB_LIST, MethodPolicy { streaming: false }),
    (METHOD_JOB_GET, MethodPolicy { streaming: false }),
    (METHOD_JOB_KILL, MethodPolicy { streaming: false }),
    // A result is read from a file the node owns: no events leave this node for
    // one, and the page is small enough to answer inline.
    (METHOD_RESULT_READ, MethodPolicy { streaming: false }),
    (METHOD_RESULT_LIST, MethodPolicy { streaming: false }),
    (METHOD_RESULT_RELEASE, MethodPolicy { streaming: false }),
    (METHOD_WORKSPACE_OPEN, MethodPolicy { streaming: false }),
    (METHOD_WORKSPACE_CLOSE, MethodPolicy { streaming: false }),
    (METHOD_WORKSPACE_RELOAD, MethodPolicy { streaming: false }),
    (METHOD_WORKSPACE_STATUS, MethodPolicy { streaming: false }),
    (METHOD_WORKSPACE_LIST, MethodPolicy { streaming: false }),
    (METHOD_SEARCH_GLOB, MethodPolicy { streaming: true }),
    (METHOD_SEARCH_GREP, MethodPolicy { streaming: true }),
    (METHOD_LSP_DIAGNOSTICS, MethodPolicy { streaming: true }),
    (METHOD_LSP_DEFINITION, MethodPolicy { streaming: true }),
    (METHOD_LSP_REFERENCES, MethodPolicy { streaming: true }),
    (METHOD_LSP_HOVER, MethodPolicy { streaming: true }),
    (METHOD_MCP_START, MethodPolicy { streaming: true }),
    (METHOD_MCP_STOP, MethodPolicy { streaming: true }),
    (METHOD_MCP_RESTART, MethodPolicy { streaming: true }),
    (METHOD_MCP_LIST, MethodPolicy { streaming: true }),
    (METHOD_MCP_DESCRIBE, MethodPolicy { streaming: true }),
    (METHOD_MCP_CALL, MethodPolicy { streaming: true }),
    (METHOD_MCP_RESOURCES, MethodPolicy { streaming: true }),
    (METHOD_MCP_RESOURCE, MethodPolicy { streaming: true }),
];

/// The policy registered for `method`, if this node dispatches it at all.
pub fn policy_for(method: &str) -> Option<&'static MethodPolicy> {
    POLICIES
        .iter()
        .find_map(|(name, policy)| (*name == method).then_some(policy))
}

/// `method_unknown` for a request naming a method this node does not dispatch.
pub(crate) fn unknown_method(method: &str) -> ProtocolError {
    ProtocolError::upstream(REASON_METHOD_UNKNOWN, format!("unknown method: {method}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use sigil_protocol::METHODS;

    #[test]
    fn the_policy_table_covers_exactly_the_protocol_methods() {
        let mut policies: Vec<&str> = POLICIES.iter().map(|(method, _)| *method).collect();
        let mut methods: Vec<&str> = METHODS.to_vec();
        policies.sort_unstable();
        methods.sort_unstable();
        assert_eq!(
            policies, methods,
            "POLICIES and METHODS must name the same methods"
        );
        let mut unique = policies.clone();
        unique.dedup();
        assert_eq!(unique, policies, "the policy table names a method once");
    }

    /// A method is streamed exactly when its handler owns a stop latch and a
    /// relative deadline; everything else is answered inline by `execute`.
    #[test]
    fn the_streaming_flag_matches_the_contract() {
        for (method, policy) in POLICIES {
            assert_eq!(
                policy.streaming,
                matches!(
                    *method,
                    METHOD_FS_IMAGE
                        | METHOD_SHELL_RUN
                        | METHOD_SHELL_START
                        | METHOD_SEARCH_GLOB
                        | METHOD_SEARCH_GREP
                        | METHOD_LSP_DIAGNOSTICS
                        | METHOD_LSP_DEFINITION
                        | METHOD_LSP_REFERENCES
                        | METHOD_LSP_HOVER
                        | METHOD_MCP_START
                        | METHOD_MCP_STOP
                        | METHOD_MCP_RESTART
                        | METHOD_MCP_LIST
                        | METHOD_MCP_DESCRIBE
                        | METHOD_MCP_CALL
                        | METHOD_MCP_RESOURCES
                        | METHOD_MCP_RESOURCE
                ),
                "{method} streaming flag"
            );
        }
    }

    #[test]
    fn an_unregistered_method_is_refused_before_anything_else() {
        assert!(policy_for("lsp.rename").is_none());
        let error = unknown_method("lsp.rename");
        assert_eq!(error.reason(), Some(REASON_METHOD_UNKNOWN));
        assert!(policy_for(METHOD_NODE_PING).is_some());
    }
}
