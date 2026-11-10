use super::*;
use sigil_protocol::NONCE_BYTES;

use crate::test_support;

fn nonce(seed: u8) -> Nonce {
    Nonce::from_bytes([seed; NONCE_BYTES])
}

fn legacy() -> LegacyIdentity {
    LegacyIdentity {
        node_id: Some("8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f".to_string()),
        public_key: Some(
            PublicKey::parse(
                "ed25519:d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
            )
            .expect("valid public key"),
        ),
        private_key: Some(
            PrivateKey::parse(
                "ed25519:9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
            )
            .expect("valid private key"),
        ),
    }
}

#[cfg(unix)]
fn mode(path: &Path) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path)
        .expect("metadata")
        .permissions()
        .mode()
        & 0o777
}

#[test]
fn generated_identity_signs_what_it_can_verify() {
    let identity = Identity::generate().expect("entropy available");
    let signature = identity.sign_auth(&nonce(1), "8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f");
    verify_auth(
        &identity.public_key(),
        &nonce(1),
        "8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f",
        &signature,
    )
    .expect("valid signature");
}

#[test]
fn signatures_are_bound_to_nonce_and_node_id() {
    let identity = Identity::generate().expect("entropy available");
    let node_id = "8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f";
    let signature = identity.sign_auth(&nonce(1), node_id);

    assert!(verify_auth(&identity.public_key(), &nonce(2), node_id, &signature).is_err());
    assert!(
        verify_auth(
            &identity.public_key(),
            &nonce(1),
            "00000000-0000-4000-8000-000000000000",
            &signature
        )
        .is_err()
    );
}

#[test]
fn another_nodes_signature_is_rejected() {
    let mine = Identity::generate().expect("entropy available");
    let theirs = Identity::generate().expect("entropy available");
    let signature = theirs.sign_auth(&nonce(3), "8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f");
    assert!(
        verify_auth(
            &mine.public_key(),
            &nonce(3),
            "8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f",
            &signature
        )
        .is_err()
    );
    assert_ne!(mine.public_key(), theirs.public_key());
}

#[test]
fn private_key_round_trips_through_the_wire_form() {
    let identity = Identity::generate().expect("entropy available");
    let private_key = identity.private_key();
    let reloaded = Identity::from_private_key(&private_key);
    assert_eq!(reloaded.public_key(), identity.public_key());
    let encoded: String = private_key.into();
    assert!(encoded.starts_with("ed25519:"));
}

#[test]
fn debug_output_shows_only_the_public_key() {
    let identity = Identity::generate().expect("entropy available");
    let debug = format!("{identity:?}");
    assert!(debug.contains(&identity.public_key().to_string()));
    let private_key: String = identity.private_key().into();
    assert!(!debug.contains(&private_key["ed25519:".len()..]));
}

// ---- the state directory ------------------------------------------

#[test]
fn a_created_identity_lives_in_the_state_directory_with_owner_only_mode() {
    let state = test_support::temp_dir("identity-created").join("state");
    let loaded = load_or_create(&state, None).expect("creates");

    assert_eq!(loaded.origin, Origin::Created);
    assert_eq!(loaded.path, state.join(paths::IDENTITY_FILE_NAME));
    assert!(loaded.path.exists());
    assert!(uuid::Uuid::parse_str(loaded.node.node_id()).is_ok());
    #[cfg(unix)]
    assert_eq!(mode(&loaded.path), 0o600, "identity must be owner-only");
    #[cfg(unix)]
    assert_eq!(mode(&state), 0o700, "the state directory is owner-only");
}

#[test]
fn a_second_start_reuses_the_identity_and_changes_nothing() {
    let state = test_support::temp_dir("identity-reuse");
    let first = load_or_create(&state, None).expect("creates");
    let bytes = std::fs::read(&first.path).expect("reads");

    let second = load_or_create(&state, None).expect("loads");
    assert_eq!(second.origin, Origin::Existing);
    assert_eq!(second.node.node_id(), first.node.node_id());
    assert_eq!(second.node.public_key(), first.node.public_key());
    assert_eq!(std::fs::read(&second.path).expect("reads"), bytes);
}

#[test]
fn legacy_fields_migrate_once_and_are_never_rewritten() {
    let state = test_support::temp_dir("identity-migrate");
    let legacy = legacy();

    let first = load_or_create(&state, Some(&legacy)).expect("migrates");
    assert_eq!(first.origin, Origin::Migrated);
    assert_eq!(first.node.node_id(), legacy.node_id.as_deref().unwrap());
    assert_eq!(first.node.public_key(), legacy.public_key.clone().unwrap());
    let bytes = std::fs::read(&first.path).expect("reads");
    #[cfg(unix)]
    assert_eq!(mode(&first.path), 0o600);

    // The second start reports nothing and keeps the migrated identity, even
    // if the config still carries the old fields.
    let second = load_or_create(&state, Some(&legacy)).expect("loads");
    assert_eq!(second.origin, Origin::Existing);
    assert_eq!(second.node.node_id(), first.node.node_id());
    assert_eq!(std::fs::read(&second.path).expect("reads"), bytes);

    // A different legacy key cannot replace the stored identity.
    let other = NodeIdentity::generate().expect("entropy available");
    let stolen = LegacyIdentity {
        node_id: Some(other.node_id().to_string()),
        public_key: Some(other.public_key()),
        private_key: other.identity().private_key().into(),
    };
    let third = load_or_create(&state, Some(&stolen)).expect("loads");
    assert_eq!(third.origin, Origin::Existing);
    assert_eq!(third.node.public_key(), first.node.public_key());
    assert_eq!(std::fs::read(&third.path).expect("reads"), bytes);
}

#[test]
fn a_keyless_config_starts_by_creating_an_identity() {
    // No legacy fields at all is exactly what a current config produces.
    let state = test_support::temp_dir("identity-keyless");
    let loaded = load_or_create(&state, None).expect("creates");
    assert_eq!(loaded.origin, Origin::Created);
    assert!(loaded.path.is_file());
}

#[test]
fn an_existing_identity_is_not_overwritten_without_force() {
    let state = test_support::temp_dir("identity-force");
    let first = load_or_create(&state, None).expect("creates");
    let before = std::fs::read(&first.path).expect("reads");

    let other = NodeIdentity::generate().expect("entropy available");
    let error = store(&state, &other, false).expect_err("refuses to overwrite");
    assert!(matches!(error, IdentityError::Exists { .. }));
    assert_eq!(std::fs::read(&first.path).expect("reads"), before);

    store(&state, &other, true).expect("force replaces the identity");
    let after = load(&first.path).expect("loads");
    assert_eq!(after.node.node_id(), other.node_id());
    assert_ne!(after.node.public_key(), first.node.public_key());
    #[cfg(unix)]
    assert_eq!(mode(&first.path), 0o600, "a forced rewrite is tightened");
}

#[test]
fn a_legacy_node_id_alone_is_kept_and_gets_a_key_pair() {
    let state = test_support::temp_dir("identity-keep-id");
    let legacy = LegacyIdentity {
        node_id: Some("8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f".to_string()),
        ..LegacyIdentity::default()
    };
    let loaded = load_or_create(&state, Some(&legacy)).expect("migrates");
    assert_eq!(loaded.origin, Origin::Migrated);
    assert_eq!(
        loaded.node.node_id(),
        "8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f"
    );
}

#[test]
fn a_legacy_key_pair_halves_that_disagree_are_refused() {
    let other = NodeIdentity::generate().expect("entropy available");
    let mismatched = LegacyIdentity {
        node_id: None,
        public_key: Some(other.public_key()),
        private_key: legacy().private_key,
    };
    let error = NodeIdentity::from_legacy(&mismatched).expect_err("halves disagree");
    assert!(matches!(error, IdentityError::KeyMismatch { .. }));
    assert_eq!(
        error.to_string(),
        "public key in the config does not match its private key"
    );
}

#[test]
fn a_legacy_public_key_without_the_private_half_is_refused() {
    let legacy = LegacyIdentity {
        public_key: legacy().public_key,
        ..LegacyIdentity::default()
    };
    let error = NodeIdentity::from_legacy(&legacy).expect_err("cannot sign");
    assert!(matches!(error, IdentityError::LegacyPublicKeyOnly));
    assert!(error.to_string().contains("identity.toml"));
}

#[test]
fn a_legacy_node_id_that_is_not_a_uuid_is_refused() {
    let legacy = LegacyIdentity {
        node_id: Some("not-a-uuid".to_string()),
        ..LegacyIdentity::default()
    };
    assert!(matches!(
        NodeIdentity::from_legacy(&legacy),
        Err(IdentityError::BadNodeId(id)) if id == "not-a-uuid"
    ));
}

#[test]
fn an_identity_file_with_disagreeing_halves_is_refused() {
    let state = test_support::temp_dir("identity-file-halves");
    let node = NodeIdentity::generate().expect("entropy available");
    let path = store(&state, &node, false).expect("stores");

    let other = NodeIdentity::generate().expect("entropy available");
    let secret: String = node.identity().private_key().into();
    let text = format!(
        "node_id = {:?}\npublic_key = \"{}\"\nprivate_key = \"{secret}\"\n",
        node.node_id(),
        other.public_key()
    );
    std::fs::write(&path, text).expect("writes");
    let error = load(&path).expect_err("halves disagree");
    assert!(matches!(error, IdentityError::KeyMismatch { .. }));
}

#[test]
fn an_identity_file_with_a_bad_node_id_is_refused() {
    let state = test_support::temp_dir("identity-file-node-id");
    let node = NodeIdentity::generate().expect("entropy available");
    let path = store(&state, &node, false).expect("stores");
    let secret: String = node.identity().private_key().into();
    let text = format!(
        "node_id = \"not-a-uuid\"\npublic_key = \"{}\"\nprivate_key = \"{secret}\"\n",
        node.public_key()
    );
    std::fs::write(&path, text).expect("writes");
    assert!(matches!(load(&path), Err(IdentityError::BadNodeId(_))));
}

#[test]
fn parse_errors_do_not_echo_the_document() {
    let state = test_support::temp_dir("identity-parse-secret");
    let path = state.join(paths::IDENTITY_FILE_NAME);
    std::fs::write(
        &path,
        "private_key = \"ed25519:9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60\"\nnode_id = ",
    )
    .expect("writes");
    let error = load(&path).expect_err("invalid TOML");
    let message = error.to_string();
    assert!(matches!(error, IdentityError::Parse { .. }));
    assert!(
        !message.contains("9d61b19d"),
        "parse errors must not echo the document: {message}"
    );
}

#[test]
fn the_debug_form_carries_the_node_id_and_only_the_public_key() {
    let node = NodeIdentity::generate().expect("entropy available");
    let debug = format!("{node:?}");
    assert!(debug.contains(node.node_id()));
    assert!(debug.contains(&node.public_key().to_string()));
    let secret: String = node.identity().private_key().into();
    assert!(!debug.contains(&secret["ed25519:".len()..]));
}
