use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// `node.describe` parameters: the name the caller already resolved.
///
/// The answer always names the node that actually answered, so `name` is the
/// caller's expectation rather than a filter: a caller whose alias resolved to a
/// different machine sees that in `result.name` instead of being served prose
/// from a machine it never addressed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct NodeDescribeParams {
    pub name: String,
}

/// `node.describe` result: the node's own name and the whole operator-written
/// description. A listing (`NodeMeta`) only carries
/// [`crate::MAX_DESCRIPTION_SUMMARY_BYTES`] of it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct NodeDescribeResult {
    /// The name this node declares. It is the answer's own truth, not an echo of
    /// the request, so a mismatch is visible to the caller.
    pub name: String,
    /// The `hello.description` prose, verbatim; empty when the node has none.
    pub description: String,
}
