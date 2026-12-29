use std::io::Write;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::time::timeout;

use super::*;

const ROLE: &str = "WEAVED_TEST_JOB_ROLE";
const CASE: &str = "process::tests::a_windows_job_owns_descendants_after_its_leader_exits";
const READY: &str = "native-job-descendant-ready";
const SURVIVED: &str = "native-job-descendant-survived";
const BUDGET: Duration = Duration::from_secs(3);

#[tokio::test]
async fn a_windows_job_owns_descendants_after_its_leader_exits() {
  match std::env::var(ROLE).as_deref() {
    Ok("leader") => {
      let _descendant = tokio::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", CASE, "--nocapture"])
        .env(ROLE, "descendant")
        .spawn()
        .expect("start a descendant with inherited stdout");
      std::process::exit(23);
    }
    Ok("descendant") => {
      println!("\n{READY}");
      std::io::stdout().flush().unwrap();
      std::thread::sleep(Duration::from_secs(30));
      println!("{SURVIVED}");
      return;
    }
    _ => {}
  }

  for explicit_stop in [true, false] {
    let mut command = CommandWrap::with_new(std::env::current_exe().unwrap(), |command| {
      command
        .args(["--exact", CASE, "--nocapture"])
        .env(ROLE, "leader")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    });
    configure_tree(&mut command, false);
    let mut child = command.spawn().expect("start the job");
    let mut stdout = BufReader::new(child.stdout().take().expect("capture stdout"));
    let status = timeout(BUDGET, wait_leader(&mut *child))
      .await
      .expect("the leader exits while the descendant owns stdout")
      .expect("reap the leader");
    assert_eq!(status.code(), Some(23));
    timeout(BUDGET, async {
      let mut line = String::new();
      loop {
        assert_ne!(
          stdout.read_line(&mut line).await.unwrap(),
          0,
          "descendant never reached stdout"
        );
        if line.trim() == READY {
          break;
        }
        line.clear();
      }
    })
    .await
    .expect("the descendant writes through the inherited pipe");

    if explicit_stop {
      let mut tree = Tree::new(&*child);
      tree.terminate();
      let status = wait_tree(&mut *child, BUDGET)
        .await
        .expect("the job is empty");
      assert_eq!(status.code(), Some(23), "preserve the leader's real status");
    }
    // Without an explicit stop, closing the daemon's final job handle must do
    // the same cleanup. An already-reaped leader cannot do it by itself.
    drop(child);
    let mut remainder = String::new();
    timeout(BUDGET, stdout.read_to_string(&mut remainder))
      .await
      .expect("the descendant no longer holds the pipe")
      .expect("read until EOF");
    assert!(!remainder.contains(SURVIVED));
  }
}

#[test]
fn a_windows_service_resolves_relative_programs_without_an_ambient_drive() {
  let directory = Path::new(r"C:\work\workspace with spaces");
  assert_eq!(
    windows_program(r"tools\test-server.exe", directory)
      .unwrap()
      .as_ref(),
    directory.join(r"tools\test-server.exe")
  );
  assert_eq!(
    windows_program("test-server.exe", directory)
      .unwrap()
      .as_ref(),
    Path::new("test-server.exe")
  );
  for path in [r"D:test-server.exe", r"\tools\test-server.exe"] {
    assert_eq!(
      windows_program(path, directory).unwrap_err().kind(),
      io::ErrorKind::InvalidInput
    );
  }
}
