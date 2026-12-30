//! Secrets kept in the operating system's credential store. This covers the device signing key
//! used to authenticate with Dendro and the settings of the linked Google Drive and Discord
//! accounts.

use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use ed25519_dalek::{Signer, SigningKey};
use keyring::Entry;
use rand_core::OsRng;
use serde::{de::DeserializeOwned, Serialize};

use crate::util::err;

// The service and key names must not change between releases, because upgrades rely on them to
// keep the Dendro pairing and the linked accounts.
// Distinct des associations de l’application Dendro Capture d’origine.
const KEYRING_SERVICE: &str = "DendroApp";
const KEYRING_DEVICE_KEY: &str = "device-ed25519";
pub(crate) const KEYRING_GOOGLE_DRIVE_TOKEN_KEY: &str = "google-drive";
pub(crate) const KEYRING_DISCORD_KEY: &str = "discord-bot";

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DevicePublicKey {
    public_key: String,
}

fn keyring_entry(key: &str) -> Result<Entry, String> {
    Entry::new(KEYRING_SERVICE, key).map_err(err)
}

/// Reads the JSON value stored under `key`. Returns `None` when the store has no readable entry,
/// and an error when the entry does not hold valid JSON.
pub(crate) fn load_json<T: DeserializeOwned>(key: &str) -> Result<Option<T>, String> {
    match keyring_entry(key)?.get_password() {
        Ok(raw) => serde_json::from_str::<T>(&raw).map(Some).map_err(err),
        Err(_) => Ok(None),
    }
}

pub(crate) fn save_json<T: Serialize>(key: &str, value: &T) -> Result<(), String> {
    keyring_entry(key)?
        .set_password(&serde_json::to_string(value).map_err(err)?)
        .map_err(err)
}

/// Deletes the entry under `key`. Deleting an entry that does not exist succeeds.
pub(crate) fn delete(key: &str) -> Result<(), String> {
    match keyring_entry(key)?.delete_credential() {
        Ok(()) => Ok(()),
        Err(error) => {
            let message = error.to_string();
            if message.to_ascii_lowercase().contains("no entry") {
                Ok(())
            } else {
                Err(message)
            }
        }
    }
}

/// Loads the device's Ed25519 signing key, generating and storing one on first use.
fn load_or_create_signing_key() -> Result<SigningKey, String> {
    let entry = keyring_entry(KEYRING_DEVICE_KEY)?;
    if let Ok(encoded) = entry.get_password() {
        let bytes = BASE64.decode(encoded).map_err(err)?;
        let key_bytes: [u8; 32] = bytes
            .try_into()
            .map_err(|_| "Stored Dendro App key has an invalid length".to_string())?;
        return Ok(SigningKey::from_bytes(&key_bytes));
    }

    let mut rng = OsRng;
    let signing_key = SigningKey::generate(&mut rng);
    entry
        .set_password(&BASE64.encode(signing_key.to_bytes()))
        .map_err(err)?;
    Ok(signing_key)
}

/// Returns the device's public key, creating the key pair on first use.
///
/// The keyring commands are async so the call into the OS credential store runs off the main
/// thread. While the main thread is blocked, the tray and the window controls stop responding.
#[tauri::command]
pub(crate) async fn ensure_device_keypair() -> Result<DevicePublicKey, String> {
    let signing_key = load_or_create_signing_key()?;
    Ok(DevicePublicKey {
        public_key: BASE64.encode(signing_key.verifying_key().to_bytes()),
    })
}

/// Signs a Dendro authentication challenge with the device key.
#[tauri::command]
pub(crate) async fn sign_challenge(
    challenge_id: String,
    challenge: String,
) -> Result<String, String> {
    let signing_key = load_or_create_signing_key()?;
    let message = format!("dendro-capture:{challenge_id}:{challenge}");
    Ok(BASE64.encode(signing_key.sign(message.as_bytes()).to_bytes()))
}
