use super::*;
use crate::test_support::temp_dir;

fn write_git_config(root: &Path, config: &str) {
  let git = root.join(".git");
  std::fs::create_dir_all(&git).expect("create .git");
  std::fs::write(git.join("config"), config).expect("write .git/config");
}

fn observe_with_config(root: &Path, config: &str) -> WorkspaceIdentityResult {
  write_git_config(root, config);
  observe(root).expect("the root directory is observable")
}

#[test]
fn remote_identity_matches_standalone_clients() {
  #[derive(serde::Deserialize)]
  struct Cases {
    remotes: Vec<(String, Option<String>)>,
  }
  let cases: Cases = serde_json::from_str(include_str!(
    "../../../../../conformance/memory-projects.json"
  ))
  .expect("memory project cases");
  for (raw, expected) in cases.remotes {
    assert_eq!(normalize_remote(&raw).ok(), expected, "{raw}");
  }
}

#[test]
fn static_git_config_normalizes_supported_remotes() {
  let root = temp_dir("ws-identity-remotes");
  let cases = [
    (
      "git@github.com:Acme/Grimoire.git",
      "github.com/Acme/Grimoire",
    ),
    (
      "https://user:topsecret@github.com/Acme/Grimoire.git",
      "github.com/Acme/Grimoire",
    ),
    (
      "https://github.com:443/Acme/Grimoire/",
      "github.com/Acme/Grimoire",
    ),
    (
      "ssh://git@github.com:22/Acme/Grimoire.git",
      "github.com/Acme/Grimoire",
    ),
    (
      "ssh://git@github.com:2222/Acme/Grimoire.git",
      "github.com:2222/Acme/Grimoire",
    ),
    (
      "https://gitlab.example:8443/Group/Sub/Repo.git",
      "gitlab.example:8443/Group/Sub/Repo",
    ),
    (
      "https://GitHub.COM/Org.Case/Repo.Case",
      "github.com/Org.Case/Repo.Case",
    ),
  ];
  for (raw, expected) in cases {
    let config = format!(
      "[core]\n\trepositoryformatversion = 0\n[remote \"origin\"]\n\turl = {raw}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n"
    );
    let result = observe_with_config(&root, &config);
    assert_eq!(result.remote.as_deref(), Some(expected), "{raw}");
    assert_eq!(result.ambiguous, None, "{raw}");
    assert!(result.directory.starts_with("v1-"), "{raw}");
    let encoded = serde_json::to_string(&result).expect("result encodes");
    assert!(!encoded.contains("topsecret"), "{encoded}");
    assert!(!encoded.contains("https://"), "{encoded}");
    assert!(!encoded.contains("ssh://"), "{encoded}");
  }
}

#[test]
fn static_comments_quotes_and_continuations_are_parsed_without_leaking_values() {
  let root = temp_dir("ws-identity-syntax");
  let config = "[remote \"origin\"]\n\turl = \"https://user:secret@example.test/Acme/Grimoire.git\" ; comment\n\tpushurl = https://example.test/Other/Push.git\n";
  let result = observe_with_config(&root, config);
  assert_eq!(result.remote.as_deref(), Some("example.test/Acme/Grimoire"));
  assert_eq!(result.ambiguous, None);
  let encoded = serde_json::to_string(&result).expect("result encodes");
  assert!(!encoded.contains("secret"));
  assert!(!encoded.contains("Push"));
}

#[test]
fn static_worktree_and_submodule_gitdir_files_are_followed_inside_workspace() {
  let root = temp_dir("ws-identity-worktree");
  let real_git = root.join(".git-real");
  let worktree_gitdir = real_git.join("worktrees").join("linked");
  std::fs::create_dir_all(&worktree_gitdir).expect("create worktree gitdir");
  std::fs::write(
    real_git.join("config"),
    "[remote \"origin\"]\n\turl = https://example.test/Team/Repo.git\n",
  )
  .expect("write main config");
  std::fs::write(worktree_gitdir.join("commondir"), "../..\n").expect("write commondir");
  let canonical_gitdir = std::fs::canonicalize(&worktree_gitdir).expect("canonical gitdir");
  std::fs::write(
    root.join(".git"),
    format!("gitdir: {}\n", canonical_gitdir.display()),
  )
  .expect("write .git file");
  let result = observe(&root).expect("worktree root is observable");
  assert_eq!(result.remote.as_deref(), Some("example.test/Team/Repo"));
  assert_eq!(result.ambiguous, None);

  let submodule = temp_dir("ws-identity-submodule");
  let module = submodule.join("modules").join("sub");
  std::fs::create_dir_all(&module).expect("create submodule gitdir");
  std::fs::write(
    module.join("config"),
    "[remote \"origin\"]\n\turl = git@example.test:Team/Sub.git\n",
  )
  .expect("write submodule config");
  std::fs::write(submodule.join(".git"), "gitdir: modules/sub\n").expect("write submodule pointer");
  let result = observe(&submodule).expect("submodule root is observable");
  assert_eq!(result.remote.as_deref(), Some("example.test/Team/Sub"));
  assert_eq!(result.ambiguous, None);
}

#[test]
fn git_metadata_pointing_outside_workspace_is_denied() {
  let outside = temp_dir("ws-identity-outside-gitdir");
  let outside_git = outside.join(".git");
  let outside_worktree = outside_git.join("worktrees").join("linked");
  std::fs::create_dir_all(&outside_worktree).expect("create outside gitdir");
  std::fs::write(
    outside_git.join("config"),
    "[remote \"origin\"]\n\turl = https://example.test/Outside/Repo.git\n",
  )
  .expect("write outside config");
  std::fs::write(outside_worktree.join("commondir"), "../..\n").expect("write outside commondir");

  let root = temp_dir("ws-identity-outside-root");
  let canonical_outside =
    std::fs::canonicalize(&outside_worktree).expect("canonical outside gitdir");
  std::fs::write(
    root.join(".git"),
    format!("gitdir: {}\n", canonical_outside.display()),
  )
  .expect("write outside .git pointer");
  let result = observe(&root).expect("root is observable");
  assert_eq!(result.remote, None);
  assert_eq!(result.ambiguous, Some(true));

  let relative_root = temp_dir("ws-identity-outside-relative");
  let outside_name = outside
    .file_name()
    .expect("outside basename")
    .to_string_lossy();
  std::fs::write(
    relative_root.join(".git"),
    format!("gitdir: ../{outside_name}/.git/worktrees/linked\n"),
  )
  .expect("write parent-relative pointer");
  let result = observe(&relative_root).expect("root is observable");
  assert_eq!(result.remote, None);
  assert_eq!(result.ambiguous, Some(true));

  let commondir_root = temp_dir("ws-identity-outside-commondir");
  let local_git = commondir_root.join(".git-real");
  let local_worktree = local_git.join("worktrees").join("linked");
  std::fs::create_dir_all(&local_worktree).expect("create local worktree gitdir");
  std::fs::write(
    local_git.join("config"),
    "[remote \"origin\"]\n\turl = https://example.test/Local/Repo.git\n",
  )
  .expect("write local config");
  std::fs::write(
    local_worktree.join("commondir"),
    format!("{}\n", outside_git.display()),
  )
  .expect("write outside commondir");
  std::fs::write(
    commondir_root.join(".git"),
    "gitdir: .git-real/worktrees/linked\n",
  )
  .expect("write local worktree pointer");
  let result = observe(&commondir_root).expect("root is observable");
  assert_eq!(result.remote, None);
  assert_eq!(result.ambiguous, Some(true));
}

#[cfg(unix)]
#[test]
fn symlinked_git_paths_are_rejected_including_worktrees() {
  use std::os::unix::fs::symlink;

  let root = temp_dir("ws-identity-symlink-config");
  let victim = temp_dir("ws-identity-symlink-victim");
  write_git_config(
    &victim,
    "[remote \"origin\"]\n\turl = https://example.test/Team/Repo.git\n",
  );
  std::fs::create_dir_all(root.join(".git")).expect("create .git");
  symlink(
    victim.join(".git").join("config"),
    root.join(".git").join("config"),
  )
  .expect("symlink config");
  let result = observe(&root).expect("root is still observable");
  assert_eq!(result.remote, None);
  assert_eq!(result.ambiguous, Some(true));

  let linked_root = temp_dir("ws-identity-symlink-gitdir");
  symlink(victim.join(".git"), linked_root.join(".git")).expect("symlink .git");
  let result = observe(&linked_root).expect("root is still observable");
  assert_eq!(result.remote, None);
  assert_eq!(result.ambiguous, Some(true));

  let workspace = temp_dir("ws-identity-symlink-worktree");
  let target = temp_dir("ws-identity-symlink-target");
  std::fs::write(
    target.join("config"),
    "[remote \"origin\"]\n\turl = https://example.test/Team/Repo.git\n",
  )
  .expect("write target config");
  let linked = workspace.parent().expect("parent").join(format!(
    "{}-gitdir-link",
    workspace.file_name().expect("name").to_string_lossy()
  ));
  symlink(&target, &linked).expect("symlink target gitdir");
  let absolute = std::fs::canonicalize(workspace.parent().expect("parent"))
    .expect("canonical parent")
    .join(linked.file_name().expect("link name"));
  std::fs::write(
    workspace.join(".git"),
    format!("gitdir: {}\n", absolute.display()),
  )
  .expect("write worktree pointer");
  let result = observe(&workspace).expect("root is still observable");
  assert_eq!(result.remote, None);
  assert_eq!(result.ambiguous, Some(true));

  let inside_link = temp_dir("ws-identity-symlink-inside");
  let inside_target = inside_link.join("real-git");
  std::fs::create_dir_all(&inside_target).expect("create target gitdir");
  std::fs::write(
    inside_target.join("config"),
    "[remote \"origin\"]\n\turl = https://example.test/Team/Repo.git\n",
  )
  .expect("write target config");
  symlink(&inside_target, inside_link.join("link-git")).expect("symlink inside gitdir");
  std::fs::write(inside_link.join(".git"), "gitdir: link-git\n").expect("write pointer");
  let result = observe(&inside_link).expect("root is still observable");
  assert_eq!(result.remote, None);
  assert_eq!(result.ambiguous, Some(true));
}

#[test]
fn include_and_rewrite_config_is_not_followed() {
  let parent = temp_dir("ws-identity-include");
  let root = parent.join("repo");
  std::fs::create_dir_all(root.join(".git")).expect("create .git");
  std::fs::write(
    parent.join("inherited.config"),
    "[remote \"origin\"]\n\turl = https://example.test/Inherited/Repo.git\n",
  )
  .expect("write inherited config");
  std::fs::write(
    root.join(".git").join("config"),
    "[include]\n\tpath = ../inherited.config\n[includeIf \"gitdir:/tmp/**\"]\n\tpath = ../inherited.config\n",
  )
  .expect("write include-only config");
  let result = observe(&root).expect("root is observable");
  assert_eq!(result.remote, None);
  assert_eq!(result.ambiguous, None);

  write_git_config(
    &root,
    "[url \"https://mirror.example/\"]\n\tinsteadOf = https://origin.example/\n[remote \"origin\"]\n\turl = https://origin.example/Team/Repo.git\n",
  );
  let result = observe(&root).expect("root is observable");
  assert_eq!(result.remote.as_deref(), Some("origin.example/Team/Repo"));
  assert_eq!(result.ambiguous, None);
}

#[test]
fn multiple_or_unusable_remotes_are_ambiguous() {
  let root = temp_dir("ws-identity-ambiguous");
  let result = observe_with_config(
    &root,
    "[remote \"origin\"]\n\turl = https://example.test/Team/One.git\n[remote \"upstream\"]\n\turl = https://example.test/Team/Two.git\n",
  );
  assert_eq!(result.remote, None);
  assert_eq!(result.ambiguous, Some(true));

  // SSH and HTTPS spellings of the same upstream are one candidate.
  let result = observe_with_config(
    &root,
    "[remote \"origin\"]\n\turl = git@example.test:Team/One.git\n[remote \"mirror\"]\n\turl = https://example.test/Team/One\n",
  );
  assert_eq!(result.remote.as_deref(), Some("example.test/Team/One"));
  assert_eq!(result.ambiguous, None);

  // Repeating a url on one remote with different values is ambiguous too.
  let result = observe_with_config(
    &root,
    "[remote \"origin\"]\n\turl = https://example.test/Team/One.git\n\turl = https://example.test/Team/Two.git\n",
  );
  assert_eq!(result.remote, None);
  assert_eq!(result.ambiguous, Some(true));

  // One valid and one rejected candidate cannot be confirmed.
  let result = observe_with_config(
    &root,
    "[remote \"origin\"]\n\turl = https://example.test/Team/One.git\n[remote \"local\"]\n\turl = file:///srv/One.git\n",
  );
  assert_eq!(result.remote, None);
  assert_eq!(result.ambiguous, Some(true));

  // Every unusable form is ambiguous rather than a silent non-Git answer.
  for config in [
    "[remote \"origin\"]\n\turl = file:///srv/One.git\n",
    "[remote \"origin\"]\n\turl = http://example.test/Team/One.git\n",
    "[remote \"origin\"]\n\turl = https://example.test/Team/One.git?token=1\n",
    "[remote \"origin\"]\n",
    "[remote \"origin\"\n",
    "[remote \"\"]\n\turl = https://example.test/Team/One.git\n",
    "[remote]\n\turl = https://example.test/Team/One.git\n",
    "[remote \"origin\"]\n\turl = https://example.test/Team/One.git\n\turl\n",
  ] {
    let result = observe_with_config(&root, config);
    assert_eq!(result.remote, None, "{config}");
    assert_eq!(result.ambiguous, Some(true), "{config}");
  }

  // A repository with no remote declared is simply without a candidate.
  let result = observe_with_config(&root, "[core]\n\trepositoryformatversion = 0\n");
  assert_eq!(result.remote, None);
  assert_eq!(result.ambiguous, None);

  // A directory with no `.git` is not a Git repository at all.
  let plain = temp_dir("ws-identity-plain");
  let result = observe(&plain).expect("plain directory is observable");
  assert_eq!(result.remote, None);
  assert_eq!(result.ambiguous, None);
}

#[test]
fn comments_do_not_continue_into_remote_sections() {
  let root = temp_dir("ws-identity-comment-continuation");
  let result = observe_with_config(
    &root,
    "# a whole-line comment ending in a backslash \\\n[remote \"origin\"]\n\turl = https://example.test/Team/Repo.git\n",
  );
  assert_eq!(result.remote.as_deref(), Some("example.test/Team/Repo"));
  assert_eq!(result.ambiguous, None);

  let result = observe_with_config(
    &root,
    "[remote \"origin\"]\n\turl = https://example.test/Team/One.git # comment \\\n[remote \"upstream\"]\n\turl = https://example.test/Team/Two.git\n",
  );
  assert_eq!(result.remote, None);
  assert_eq!(result.ambiguous, Some(true));
}

#[test]
fn invalid_git_files_are_ambiguous() {
  let root = temp_dir("ws-identity-invalid-gitfile");
  std::fs::write(root.join(".git"), "not a gitdir pointer\n").expect("write bad pointer");
  let result = observe(&root).expect("root is observable");
  assert_eq!(result.remote, None);
  assert_eq!(result.ambiguous, Some(true));

  let empty = temp_dir("ws-identity-empty-gitdir");
  std::fs::create_dir_all(empty.join(".git")).expect("create .git");
  let result = observe(&empty).expect("root is observable");
  assert_eq!(result.remote, None);
  assert_eq!(result.ambiguous, Some(true));
}

#[test]
fn unsafe_and_unsupported_remote_forms_are_rejected() {
  for raw in [
    "",
    "file:///srv/repo",
    "/srv/repo",
    "../repo",
    "C:/repo",
    "C:/Users/Team/Repo",
    "http://github.com/Org/Repo.git",
    "git://github.com/Org/Repo.git",
    "ext::sh -c echo",
    "https://github.com/OnlyOne.git",
    "https://github.com/Org/Repo?token=1",
    "https://github.com/Org/Repo#fragment",
    "https://github.com/Org/../Repo",
    "https://github.com/Org/../Team/Repo",
    "https://github.com/Org//Repo",
    "https://github.com/Org/%2E%2E/Repo",
    "https://github.com/Org/Repo%2FOther",
    "https://github.com/Org/Repo with space",
    "https://github.com",
    "host:Org",
    "host:../repo",
    "user:pass@host:Org/Repo",
    "https://host/",
  ] {
    assert!(normalize_remote(raw).is_err(), "{raw} must be rejected");
  }
  assert_eq!(
    normalize_remote("ssh://git@github.com:22/Acme/Grimoire.git"),
    Ok("github.com/Acme/Grimoire".to_string())
  );
  assert_eq!(
    normalize_remote("git@github.com:Acme/Grimoire"),
    Ok("github.com/Acme/Grimoire".to_string())
  );
}

#[test]
fn physical_identity_is_stable_and_changes_on_directory_replacement() {
  let parent = temp_dir("ws-identity-physical");
  let root = parent.join("project");
  std::fs::create_dir_all(&root).expect("create project");

  let metadata = std::fs::metadata(&root).expect("root metadata");
  let Some(birth) = birth_time(&metadata) else {
    let error = observe(&root).expect_err("a filesystem without a generation must fail closed");
    assert_eq!(error.reason(), Some(REASON_IDENTITY_UNAVAILABLE));
    return;
  };
  let token = physical_token(&metadata).expect("platform identity");
  assert!(token.contains(&format!("-b{birth}")), "{token}");
  let first = observe(&root).expect("first observation").directory;
  let second = observe(&root).expect("second observation").directory;
  assert_eq!(first, second, "the same directory is the same identity");
  assert!(first.starts_with("v1-"));

  let moved = parent.join("moved");
  std::fs::rename(&root, &moved).expect("move original directory aside");
  std::fs::create_dir_all(&root).expect("replace directory at the same path");
  let replaced = observe(&root).expect("replacement observation").directory;
  let original = observe(&moved)
    .expect("original still observable")
    .directory;
  assert_eq!(
    original, first,
    "renaming does not change physical identity"
  );
  assert_ne!(
    replaced, first,
    "a replacement at the same path is a different physical identity"
  );
}

#[cfg(unix)]
#[test]
fn registered_root_redirect_is_refused_even_without_git() {
  use std::os::unix::fs::symlink;

  let parent = temp_dir("ws-identity-registered-redirect");
  let root = parent.join("project");
  let other = parent.join("other");
  std::fs::create_dir_all(&root).expect("create project");
  std::fs::create_dir_all(&other).expect("create other");
  let registered = std::fs::canonicalize(&root).expect("canonical registered root");
  std::fs::rename(&root, parent.join("moved")).expect("move original aside");
  symlink(&other, &root).expect("replace root with symlink");
  let error = observe_registered(&root, &registered).expect_err("redirected root must be refused");
  assert_eq!(error.reason(), Some(REASON_DIRECTORY_CHANGED));
}

#[test]
fn unavailable_roots_fail_without_echoing_the_path() {
  let root = temp_dir("ws-identity-unavailable");
  let missing = root.join("missing-secret-name");
  let file = root.join("not-a-directory-secret");
  std::fs::write(&file, "x").expect("write file");
  for candidate in [&missing, &file] {
    let error = observe(candidate).expect_err("must be unavailable");
    assert_eq!(
      error.reason(),
      Some(REASON_IDENTITY_UNAVAILABLE),
      "{error:?}"
    );
    assert!(!error.message.contains("secret"), "{error:?}");
  }
}
