//! `authPayloadEncrypted` decryption. Parity: `decryptAgentPayload` in
//! `apps/agent/src/agentProtocol.ts`; format written by `server/src/lib/crypto.ts`:
//! `enc:<ivHex>:<authTagHex>:<cipherHex>`, AES-256-GCM.

use aes_gcm::aead::consts::{U12, U16};
use aes_gcm::aead::generic_array::GenericArray;
use aes_gcm::aead::{AeadInPlace, KeyInit};
use aes_gcm::aes::Aes256;
use aes_gcm::AesGcm;

use crate::config::AgentKeySource;

fn key_for_version(version: u64, keys: &AgentKeySource) -> Option<Vec<u8>> {
    let hex_key = keys
        .encryption_keys_by_version
        .get(&version)
        .or(keys.fallback_encryption_key.as_ref())?;
    hex::decode(hex_key).ok()
}

fn decrypt_gcm(key: &[u8], iv: &[u8], tag: &[u8], data: &[u8]) -> Option<Vec<u8>> {
    if tag.len() != 16 {
        return None;
    }
    let mut buf = data.to_vec();
    let tag = GenericArray::from_slice(tag);
    match iv.len() {
        // Node's server writes 16-byte IVs; 12 bytes is the GCM default.
        12 => AesGcm::<Aes256, U12>::new_from_slice(key)
            .ok()?
            .decrypt_in_place_detached(GenericArray::from_slice(iv), b"", &mut buf, tag)
            .ok()?,
        16 => AesGcm::<Aes256, U16>::new_from_slice(key)
            .ok()?
            .decrypt_in_place_detached(GenericArray::from_slice(iv), b"", &mut buf, tag)
            .ok()?,
        _ => return None,
    }
    Some(buf)
}

/// Returns the plaintext, or the input unchanged when it is not encrypted,
/// no key is configured, or decryption fails (same fallbacks as TS).
pub fn decrypt_agent_payload(
    ciphertext: Option<&str>,
    key_version: u64,
    keys: &AgentKeySource,
) -> Option<String> {
    let ciphertext = ciphertext.filter(|c| !c.is_empty())?;
    if !ciphertext.starts_with("enc:") {
        return Some(ciphertext.to_string());
    }
    let Some(key) = key_for_version(key_version, keys) else {
        return Some(ciphertext.to_string());
    };
    let parts: Vec<&str> = ciphertext.split(':').collect();
    if parts.len() != 4 {
        return Some(ciphertext.to_string());
    }
    let decoded = (|| {
        let iv = hex::decode(parts[1]).ok()?;
        let tag = hex::decode(parts[2]).ok()?;
        let data = hex::decode(parts[3]).ok()?;
        decrypt_gcm(&key, &iv, &tag, &data)
    })();
    match decoded {
        Some(plain) => Some(String::from_utf8_lossy(&plain).into_owned()),
        None => Some(ciphertext.to_string()),
    }
}

/// Test helper mirroring `encrypt()` in `server/src/lib/crypto.ts` (16-byte IV).
#[doc(hidden)]
pub fn encrypt_like_server(plaintext: &str, key_hex: &str, iv: &[u8]) -> String {
    let key = hex::decode(key_hex).expect("hex key");
    let mut buf = plaintext.as_bytes().to_vec();
    let tag = match iv.len() {
        12 => AesGcm::<Aes256, U12>::new_from_slice(&key)
            .unwrap()
            .encrypt_in_place_detached(GenericArray::from_slice(iv), b"", &mut buf)
            .unwrap(),
        16 => AesGcm::<Aes256, U16>::new_from_slice(&key)
            .unwrap()
            .encrypt_in_place_detached(GenericArray::from_slice(iv), b"", &mut buf)
            .unwrap(),
        n => panic!("unsupported iv length {n}"),
    };
    format!(
        "enc:{}:{}:{}",
        hex::encode(iv),
        hex::encode(tag),
        hex::encode(buf)
    )
}
