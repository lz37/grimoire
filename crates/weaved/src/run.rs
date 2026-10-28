//! The connection loop: connect, handshake, answer `node.ping`, close cleanly.
//!
//! M0a has no reconnect: when the socket closes, the process exits. A single
//! connection is enough for the slice and keeps failure semantics obvious.

use futures_util::{SinkExt, StreamExt};
use sigil_protocol::{
    CLOSE_BAD_FRAME, HEARTBEAT_PING_INTERVAL_MS, HEARTBEAT_PONG_TIMEOUT_MS, PROTOCOL_VERSION,
    close_reason,
};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::{WebSocketStream, connect_async};

use crate::config::Config;
use crate::identity::Identity;
use crate::session::{Action, Phase, Session};

#[derive(Debug, thiserror::Error)]
pub enum RunError {
    #[error("public key in config does not match the private key")]
    KeyMismatch,
    #[error("websocket error: {0}")]
    WebSocket(Box<tokio_tungstenite::tungstenite::Error>),
    #[error("cannot encode frame: {0}")]
    Encode(#[from] serde_json::Error),
}

impl From<tokio_tungstenite::tungstenite::Error> for RunError {
    fn from(error: tokio_tungstenite::tungstenite::Error) -> Self {
        Self::WebSocket(Box::new(error))
    }
}

/// Derive the identity and refuse a config whose key halves disagree.
fn identity_for(config: &Config) -> Result<Identity, RunError> {
    let identity = Identity::from_private_key(&config.private_key);
    if identity.public_key() != config.public_key {
        return Err(RunError::KeyMismatch);
    }
    Ok(identity)
}

pub async fn run(config: &Config) -> Result<(), RunError> {
    let identity = identity_for(config)?;
    install_crypto_provider();

    eprintln!(
        "weaved: connecting to {} as node {} ({}), public key {}",
        config.sigil, config.node_id, config.name, config.public_key
    );
    let (mut socket, _response) = connect_async(config.sigil.as_str()).await?;

    let mut session = Session::new(identity, config.node_id.clone(), config.name.clone());
    if !send_action(&mut socket, session.start()).await? {
        return Ok(());
    }
    eprintln!("weaved: hello sent (protocol {})", PROTOCOL_VERSION);

    let mut announced_ready = false;
    loop {
        let message = match socket.next().await {
            None => {
                eprintln!("weaved: connection closed by sigil");
                return Ok(());
            }
            Some(Err(error)) => return Err(error.into()),
            Some(Ok(message)) => message,
        };

        let action = match message {
            Message::Text(text) => session.on_text(text.as_str()),
            Message::Binary(_) => Action::Close {
                code: CLOSE_BAD_FRAME,
            },
            // tungstenite queues the matching pong for every ping it reads, so
            // heartbeats need no application code.
            Message::Ping(_) | Message::Pong(_) => continue,
            Message::Close(frame) => {
                match frame {
                    Some(frame) => eprintln!(
                        "weaved: close frame from sigil: {} ({})",
                        u16::from(frame.code),
                        frame.reason.as_str()
                    ),
                    None => eprintln!("weaved: close frame from sigil"),
                }
                return Ok(());
            }
            Message::Frame(_) => continue,
        };

        if !send_action(&mut socket, action).await? {
            return Ok(());
        }

        if !announced_ready && session.phase() == Phase::Ready {
            announced_ready = true;
            eprintln!(
                "weaved: authenticated; heartbeat ping {} ms / pong timeout {} ms",
                HEARTBEAT_PING_INTERVAL_MS, HEARTBEAT_PONG_TIMEOUT_MS
            );
        }
    }
}

/// Returns `Ok(false)` when the connection is finished.
async fn send_action<S>(socket: &mut WebSocketStream<S>, action: Action) -> Result<bool, RunError>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    match action {
        Action::Idle => Ok(true),
        Action::Send(frame) => {
            let text = serde_json::to_string(&frame)?;
            socket.send(Message::text(text)).await?;
            Ok(true)
        }
        Action::Close { code } => {
            let frame = CloseFrame {
                code: code.into(),
                reason: close_reason(code).into(),
            };
            eprintln!("weaved: closing with {code} ({})", close_reason(code));
            // A failed close still ends the session: dropping the socket is enough.
            let _ = socket.close(Some(frame)).await;
            Ok(false)
        }
    }
}

/// rustls needs a process-level crypto provider before the first `wss://`
/// connection; this crate enables the `ring` provider (see Cargo.toml).
fn install_crypto_provider() {
    static INSTALL: std::sync::Once = std::sync::Once::new();
    INSTALL.call_once(|| {
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use sigil_protocol::{CLOSE_BAD_FRAME, PrivateKey, close_reason};

    use crate::config::Config;
    use crate::identity::Identity;

    /// The public half is derived from the fixed test secret, so no test depends
    /// on a hard-coded key vector.
    fn matching_config() -> Config {
        let private_key = PrivateKey::parse(
            "ed25519:9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
        )
        .expect("valid private key");
        let public_key = Identity::from_private_key(&private_key).public_key();
        Config {
            node_id: "8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f".to_string(),
            name: "win-box".to_string(),
            sigil: "ws://127.0.0.1:9/sigil".to_string(),
            public_key,
            private_key,
        }
    }

    #[test]
    fn matching_keys_are_accepted() {
        let config = matching_config();
        let identity = identity_for(&config).expect("keys agree");
        assert_eq!(identity.public_key(), config.public_key);
    }

    #[test]
    fn mismatched_config_keys_are_refused_before_connecting() {
        let other = Identity::generate().expect("entropy available");
        let mut config = matching_config();
        config.public_key = other.public_key();
        let error = identity_for(&config).expect_err("keys disagree");
        assert!(matches!(&error, RunError::KeyMismatch));
        assert_eq!(
            error.to_string(),
            "public key in config does not match the private key"
        );
    }

    #[test]
    fn crypto_provider_install_is_idempotent() {
        install_crypto_provider();
        install_crypto_provider();
    }

    #[test]
    fn close_reasons_are_never_private() {
        for code in [CLOSE_BAD_FRAME, 4001, 4002, 4007] {
            let reason = close_reason(code);
            assert!(!reason.is_empty());
            assert!(!reason.contains("ed25519:"));
        }
    }
}
