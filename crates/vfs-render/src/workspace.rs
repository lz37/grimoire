use std::fmt::Write;

use sigil_protocol::rpc::shared::ReadPage;
use sigil_protocol::rpc::workspace::WorkspaceInfo;
use vfs_core::{LineError, WORKSPACE_STATUS};

use crate::markdown::{push_identity_cell, read_view};

const WORKSPACE_HEADER: [&str; 2] = [
  "| Workspace | Root | Status | Lifecycle | Holders |",
  "| --- | --- | --- | --- | --- |",
];
const SERVICE_HEADER: [&str; 3] = ["", "| Kind | Server | Status |", "| --- | --- | --- |"];

/// Read the full workspace observation as a single status document.
///
/// # Errors
/// Returns an invalid selector error from the line core.
pub fn read_status(info: &WorkspaceInfo, tokens: &[String]) -> Result<ReadPage, LineError> {
  let mut services: Vec<_> = info
    .lsp
    .iter()
    .map(|service| ("lsp", service))
    .chain(info.mcp.iter().map(|service| ("mcp", service)))
    .collect();
  services.sort_unstable_by_key(|(kind, service)| (*kind, service.server.as_str()));
  let overview_lines = WORKSPACE_HEADER.len() + 1 + usize::from(info.environment.is_some());
  let service_lines = if services.is_empty() {
    2
  } else {
    SERVICE_HEADER.len() + services.len()
  };
  let page = read_view(
    overview_lines + service_lines,
    |line, out| match line {
      0..=1 => out.push_str(WORKSPACE_HEADER[line]),
      2 => {
        out.push('|');
        push_identity_cell(out, &info.name);
        push_identity_cell(out, &info.path);
        let _ = write!(
          out,
          " {} | {} | {} |",
          info.status.as_str(),
          info.lifecycle.as_str(),
          info.holder_count,
        );
      }
      3 if let Some(environment) = &info.environment => {
        let _ = write!(
          out,
          "Environment: {} (source: {})",
          environment.status.as_str(),
          environment.source.as_str(),
        );
      }
      line if services.is_empty() && line == overview_lines + 1 => out.push_str("No services."),
      _ => {
        let offset = line - overview_lines;
        if let Some(header) = SERVICE_HEADER.get(offset) {
          out.push_str(header);
        } else {
          let (kind, service) = services[offset - SERVICE_HEADER.len()];
          let _ = write!(out, "| {kind} |");
          push_identity_cell(out, &service.server);
          let _ = write!(out, " {} |", service.status.as_str());
        }
      }
    },
    tokens,
    WORKSPACE_STATUS,
  )?;
  Ok(page.into())
}

#[cfg(test)]
mod tests {
  use sigil_protocol::rpc::workspace::{
    EnvironmentStatus, WorkspaceEnvironment, WorkspaceLifecycle, WorkspaceService, WorkspaceStatus,
  };

  use super::*;

  fn service(name: &str) -> WorkspaceService {
    WorkspaceService {
      server: name.to_string(),
      status: WorkspaceStatus::Running,
    }
  }

  fn workspace() -> WorkspaceInfo {
    WorkspaceInfo {
      name: "proj".to_string(),
      path: "/repo".to_string(),
      status: WorkspaceStatus::Degraded,
      lifecycle: WorkspaceLifecycle::Closing,
      holder_count: 0,
      registration: None,
      lsp: vec![service("zeta"), service("alpha")],
      mcp: vec![service("alpha")],
      environment: Some(WorkspaceEnvironment {
        source: sigil_protocol::rpc::workspace::EnvironmentSource::Direnv,
        direnv: true,
        status: EnvironmentStatus::Resolved,
      }),
    }
  }

  #[test]
  fn overview_and_sorted_services_share_one_coordinate() {
    let info = workspace();
    let first = read_status(&info, &["1-7".to_string()]).expect("overview");
    assert!(first.text.contains(
      "3:| proj | /repo | degraded | closing | 0 |\n4:Environment: resolved (source: direnv)"
    ));
    assert!(!first.text.contains("alpha"));
    assert_eq!(first.next_selector, Some(vec!["8-10".to_string()]));
    let rest = read_status(&info, &first.next_selector.expect("continuation")).expect("services");
    assert_eq!(
      rest.text,
      "8:| lsp | alpha | running |\n9:| lsp | zeta | running |\n10:| mcp | alpha | running |"
    );
    assert!(!rest.truncated);
  }

  #[test]
  fn a_large_service_catalogue_starts_with_2000_folded_lines_and_reaches_eof() {
    let mut info = workspace();
    info.lsp.clear();
    info.mcp = (1..=2001)
      .rev()
      .map(|index| service(&format!("s-{index:04}")))
      .collect();
    let first = read_status(&info, &[]).expect("default page");
    assert_eq!(first.last_line, 2000);
    assert_eq!(first.total_lines, 2008);
    assert_eq!(
      first.next_selector,
      Some(vec!["folded:2001-2008".to_string()])
    );
    let last = read_status(&info, &first.next_selector.expect("continuation")).expect("rest");
    assert!(last.text.ends_with("2008:| mcp | s-2001 | running |"));
    assert_eq!(last.next_selector, None);
    let empty = read_status(&info, &["2009-".to_string()]).expect("past EOF");
    assert_eq!(empty.text, "");
    assert_eq!(empty.total_lines, 2008);
  }

  #[test]
  fn no_services_does_not_hide_the_workspace_facts() {
    let mut info = workspace();
    info.lsp.clear();
    info.mcp.clear();
    let page = read_status(&info, &["raw".to_string()]).expect("raw status");
    assert!(
      page
        .text
        .contains("| proj | /repo | degraded | closing | 0 |")
    );
    assert!(page.text.ends_with("\n\nNo services."));
  }
}
