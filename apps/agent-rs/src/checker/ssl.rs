//! Certificate expiry snapshot. Ported from `packages/checker/src/sslSnapshot.ts`.

use std::sync::Arc;
use std::time::Duration;

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, SignatureScheme};
use serde::{Deserialize, Serialize};
use url::Url;

use super::netutil;
use crate::protocol::iso_from_millis;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SslSnapshot {
    pub expires_at: Option<String>,
    pub days_remaining: Option<i64>,
    pub issuer: Option<String>,
    pub subject: Option<String>,
}

/// OpenSSL short names, as Node's `getPeerCertificate()` keys them.
fn attr_short_name(oid: &str) -> String {
    match oid {
        "2.5.4.3" => "CN",
        "2.5.4.6" => "C",
        "2.5.4.7" => "L",
        "2.5.4.8" => "ST",
        "2.5.4.9" => "street",
        "2.5.4.10" => "O",
        "2.5.4.11" => "OU",
        "2.5.4.4" => "SN",
        "2.5.4.5" => "serialNumber",
        "2.5.4.12" => "title",
        "2.5.4.15" => "businessCategory",
        "2.5.4.17" => "postalCode",
        "2.5.4.42" => "GN",
        "2.5.4.97" => "organizationIdentifier",
        "1.2.840.113549.1.9.1" => "emailAddress",
        "0.9.2342.19200300.100.1.25" => "DC",
        "0.9.2342.19200300.100.1.1" => "UID",
        "1.3.6.1.4.1.311.60.2.1.1" => "jurisdictionL",
        "1.3.6.1.4.1.311.60.2.1.2" => "jurisdictionST",
        "1.3.6.1.4.1.311.60.2.1.3" => "jurisdictionC",
        other => return other.to_string(),
    }
    .to_string()
}

/// Parity: `formatCertificateParty`. Repeated attributes are joined with ","
/// (Node exposes them as arrays, which `String()` joins the same way).
fn format_party(name: &x509_parser::x509::X509Name<'_>) -> Option<String> {
    let mut entries: Vec<(String, Vec<String>)> = Vec::new();
    for attr in name.iter_attributes() {
        let key = attr_short_name(&attr.attr_type().to_id_string());
        let value = match attr.as_str() {
            Ok(s) => s.to_string(),
            Err(_) => String::from_utf8_lossy(attr.attr_value().data).into_owned(),
        };
        match entries.iter_mut().find(|(k, _)| *k == key) {
            Some((_, values)) => values.push(value),
            None => entries.push((key, vec![value])),
        }
    }
    if entries.is_empty() {
        return None;
    }
    if let Some((_, cn)) = entries.iter().find(|(k, _)| k == "CN") {
        let cn = cn.join(",");
        if !cn.is_empty() {
            return Some(cn);
        }
    }
    let pairs: Vec<String> = entries
        .iter()
        .map(|(k, v)| (k, v.join(",")))
        .filter(|(_, v)| !v.is_empty())
        .map(|(k, v)| format!("{k}={v}"))
        .collect();
    if pairs.is_empty() {
        None
    } else {
        Some(pairs.join(", "))
    }
}

/// Parity: `buildSslSnapshot(certificate)`; `None` when the DER does not parse
/// (TS: empty certificate object).
pub fn snapshot_from_der(der: &[u8], now_ms: i64) -> Option<SslSnapshot> {
    let (_, cert) = x509_parser::parse_x509_certificate(der).ok()?;
    let expires_ms = cert.validity().not_after.timestamp() * 1000;
    let days = ((expires_ms - now_ms) as f64 / 86_400_000.0).ceil() as i64;
    Some(SslSnapshot {
        expires_at: Some(iso_from_millis(expires_ms)),
        days_remaining: Some(days),
        issuer: format_party(cert.issuer()),
        subject: format_party(cert.subject()),
    })
}

/// Accepts any certificate: the snapshot must also describe expired and
/// self-signed certificates (TS: `rejectUnauthorized: false`).
#[derive(Debug)]
struct AcceptAnyCert(Arc<rustls::crypto::CryptoProvider>);

impl ServerCertVerifier for AcceptAnyCert {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(
            message,
            cert,
            dss,
            &self.0.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &self.0.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

fn insecure_tls_config() -> rustls::ClientConfig {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    rustls::ClientConfig::builder_with_provider(provider.clone())
        .with_safe_default_protocol_versions()
        .expect("ring supports the default protocol versions")
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(AcceptAnyCert(provider)))
        .with_no_client_auth()
}

/// Parity: `fetchSslSnapshotFromTls(targetUrl, timeoutMs)`: a dedicated TLS
/// handshake without verification, reading the leaf certificate.
pub async fn fetch_snapshot_via_tls(
    target: &Url,
    timeout_ms: Option<u64>,
    allow_private_targets: bool,
) -> Result<Option<SslSnapshot>, String> {
    if target.scheme() != "https" {
        return Ok(None);
    }
    let host = netutil::socket_host(target);
    let port = target.port().unwrap_or(443);

    let handshake = async {
        let tcp = netutil::connect(&host, port, allow_private_targets).await?;
        let server_name = ServerName::try_from(host.clone()).map_err(|e| e.to_string())?;
        let connector = tokio_rustls::TlsConnector::from(Arc::new(insecure_tls_config()));
        let tls = connector
            .connect(server_name, tcp)
            .await
            .map_err(|e| e.to_string())?;
        let (_, session) = tls.get_ref();
        Ok::<_, String>(
            session
                .peer_certificates()
                .and_then(|c| c.first())
                .map(|c| c.to_vec()),
        )
    };

    let leaf = match timeout_ms {
        Some(ms) => tokio::time::timeout(Duration::from_millis(ms), handshake)
            .await
            .map_err(|_| format!("TLS handshake timed out after {ms}ms"))??,
        None => handshake.await?,
    };
    let now = chrono::Utc::now().timestamp_millis();
    Ok(leaf.and_then(|der| snapshot_from_der(&der, now)))
}

/// Parity: `resolveSslSnapshot(input, response)`.
pub async fn resolve_ssl_snapshot(
    ssl_expiry_enabled: bool,
    timeout_ms: Option<u64>,
    final_url: &Url,
    response_peer_cert: Option<&[u8]>,
    allow_private_targets: bool,
) -> Result<Option<SslSnapshot>, String> {
    if !ssl_expiry_enabled || final_url.scheme() != "https" {
        return Ok(None);
    }
    let now = chrono::Utc::now().timestamp_millis();
    if let Some(snapshot) = response_peer_cert.and_then(|der| snapshot_from_der(der, now)) {
        return Ok(Some(snapshot));
    }
    fetch_snapshot_via_tls(final_url, timeout_ms, allow_private_targets).await
}
