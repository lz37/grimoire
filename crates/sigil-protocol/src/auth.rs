//! Construction of the authentication payload that proves possession of the node
//! private key.

use crate::nonce::{NONCE_BYTES, Nonce};
use crate::version::PROTOCOL_VERSION;

/// `raw_nonce || utf8(node_id) || utf8(protocol_version)`, with no separators.
pub fn auth_payload(nonce: &Nonce, node_id: &str, protocol_version: &str) -> Vec<u8> {
    let mut payload = Vec::with_capacity(NONCE_BYTES + node_id.len() + protocol_version.len());
    payload.extend_from_slice(nonce.as_bytes());
    payload.extend_from_slice(node_id.as_bytes());
    payload.extend_from_slice(protocol_version.as_bytes());
    payload
}

/// [`auth_payload`] for the current protocol version.
pub fn auth_payload_current(nonce: &Nonce, node_id: &str) -> Vec<u8> {
    auth_payload(nonce, node_id, PROTOCOL_VERSION)
}

#[cfg(test)]
mod tests {
    use super::*;

    const NODE_ID: &str = "8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f";
    /// Hex of `auth_payload` for a nonce of raw bytes `0x00..=0x1f`, [`NODE_ID`]
    /// and the current protocol version; also pinned by
    /// `fixtures/valid/auth_payload.json`.
    const PAYLOAD_HEX: &str = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f\
38663134653435662d366131622d346433632d396532662d3061316232633364346535663\
2";

    fn nonce() -> Nonce {
        let mut raw = [0u8; NONCE_BYTES];
        for (index, slot) in raw.iter_mut().enumerate() {
            *slot = index as u8;
        }
        Nonce::from_bytes(raw)
    }

    #[test]
    fn payload_is_nonce_then_node_id_then_version() {
        let payload = auth_payload(&nonce(), NODE_ID, PROTOCOL_VERSION);
        assert_eq!(
            payload.len(),
            NONCE_BYTES + NODE_ID.len() + PROTOCOL_VERSION.len()
        );
        assert_eq!(&payload[..NONCE_BYTES], nonce().as_bytes());
        assert_eq!(
            &payload[NONCE_BYTES..NONCE_BYTES + NODE_ID.len()],
            NODE_ID.as_bytes()
        );
        assert_eq!(
            &payload[NONCE_BYTES + NODE_ID.len()..],
            crate::version::PROTOCOL_VERSION.as_bytes()
        );
        assert_eq!(crate::keys::encode_lower_hex(&payload), PAYLOAD_HEX);
    }

    #[test]
    fn payload_has_no_separators() {
        // Concatenation only: any separator or length prefix would change the bytes.
        let joined: Vec<u8> = nonce()
            .as_bytes()
            .iter()
            .copied()
            .chain(NODE_ID.bytes())
            .chain(PROTOCOL_VERSION.bytes())
            .collect();
        assert_eq!(auth_payload_current(&nonce(), NODE_ID), joined);
        assert!(!joined.contains(&b':'));
    }

    #[test]
    fn payload_changes_with_every_component() {
        let base = auth_payload(&nonce(), NODE_ID, "0");
        assert_ne!(
            base,
            auth_payload(&nonce(), "8f14e45f-0000-4000-8000-000000000000", "0")
        );
        assert_ne!(base, auth_payload(&nonce(), NODE_ID, "2"));
        assert_ne!(
            base,
            auth_payload(&Nonce::from_bytes([1u8; NONCE_BYTES]), NODE_ID, "0")
        );
    }
}
