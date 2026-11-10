use super::*;

#[tokio::test]
async fn a_read_on_this_link_authorises_an_observed_write() {
    let dir = temp_dir("exec-observed");
    let path = dir.join("a.ts");
    std::fs::write(&path, "one\n").expect("write");
    let served = path.to_string_lossy().into_owned();
    let (mut dispatcher, mut answers) =
        linked(Arc::new(NodeBackend::new(Arc::new(Shells::detect()))));

    let Response::Ok { id, result } = dispatched(
        &mut dispatcher,
        &mut answers,
        request(
            "r",
            METHOD_FS_READ,
            serde_json::json!({ "path": served, "selector": ["1-10"] }),
            10_000,
        ),
    )
    .await
    else {
        panic!("the read must succeed");
    };
    assert_eq!(id, "r");
    let read: FsReadResult = serde_json::from_value(result).expect("read shape");
    assert_eq!(read.text, "1:one");

    let Response::Ok { id, .. } = dispatched(
        &mut dispatcher,
        &mut answers,
        request(
            "w",
            METHOD_FS_WRITE,
            serde_json::json!({
                "path": served,
                "content": "two\n",
                "precondition": { "kind": "observed" },
            }),
            10_000,
        ),
    )
    .await
    else {
        panic!("the read on this link authorises the write");
    };
    assert_eq!(id, "w");
    assert_eq!(std::fs::read_to_string(&path).expect("read file"), "two\n");
}

#[tokio::test]
async fn an_observation_does_not_survive_a_reconnect() {
    let dir = temp_dir("exec-observed-reconnect");
    let path = dir.join("a.ts");
    std::fs::write(&path, "one\n").expect("write");
    let served = path.to_string_lossy().into_owned();
    let backend: Arc<dyn Backend> = Arc::new(NodeBackend::new(Arc::new(Shells::detect())));

    // The first link reads the file.
    let (mut first, mut first_answers) = linked(Arc::clone(&backend));
    let Response::Ok { .. } = dispatched(
        &mut first,
        &mut first_answers,
        request(
            "r",
            METHOD_FS_READ,
            serde_json::json!({ "path": served, "selector": ["1-10"] }),
            10_000,
        ),
    )
    .await
    else {
        panic!("the read must succeed");
    };
    drop(first);

    // A reconnected link starts with nothing observed: what the previous
    // connection read is not an observation this one may write on.
    let (mut second, mut second_answers) = linked(backend);
    let Response::Err { id, error } = dispatched(
        &mut second,
        &mut second_answers,
        request(
            "w",
            METHOD_FS_WRITE,
            serde_json::json!({
                "path": served,
                "content": "two\n",
                "precondition": { "kind": "observed" },
            }),
            10_000,
        ),
    )
    .await
    else {
        panic!("a reconnected link has observed nothing");
    };
    assert_eq!(id, "w");
    assert_eq!(error.reason(), Some("not_observed"));
    assert_eq!(std::fs::read_to_string(&path).expect("read file"), "one\n");
}
