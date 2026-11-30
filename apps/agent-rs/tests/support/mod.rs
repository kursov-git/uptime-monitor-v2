//! Local test servers: a tiny HTTP/1.1 server (plain or TLS) that records
//! requests and replies from a handler, and a UDP DNS responder.
#![allow(dead_code)]

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use hickory_resolver::proto::op::{Message, MessageType, ResponseCode};
use hickory_resolver::proto::rr::rdata::{MX, TXT};
use hickory_resolver::proto::rr::{Name, RData, Record, RecordType};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, UdpSocket};

#[derive(Debug, Clone)]
pub struct Req {
    pub method: String,
    pub path: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Req {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
    pub fn body_str(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
}

pub enum Reply {
    Http {
        status: u16,
        headers: Vec<(String, String)>,
        body: Vec<u8>,
    },
    /// Close the TCP connection with RST before answering.
    Reset,
    Delay(Duration, Box<Reply>),
    /// text/event-stream: write each chunk after its delay, then close or hang.
    Sse {
        script: Vec<(Duration, String)>,
        hang: bool,
    },
}

pub fn reply(status: u16, body: &str) -> Reply {
    Reply::Http {
        status,
        headers: Vec::new(),
        body: body.as_bytes().to_vec(),
    }
}

pub fn reply_with(status: u16, headers: &[(&str, &str)], body: &[u8]) -> Reply {
    Reply::Http {
        status,
        headers: headers
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect(),
        body: body.to_vec(),
    }
}

pub type Handler = Arc<dyn Fn(&Req) -> Reply + Send + Sync>;

pub struct Server {
    pub addr: SocketAddr,
    pub log: Arc<Mutex<Vec<Req>>>,
    task: tokio::task::JoinHandle<()>,
}

impl Server {
    pub fn url(&self, path: &str) -> String {
        format!("http://{}{}", self.addr, path)
    }
    pub fn https_url(&self, host: &str, path: &str) -> String {
        format!("https://{}:{}{}", host, self.addr.port(), path)
    }
    pub fn requests(&self) -> Vec<Req> {
        self.log.lock().unwrap().clone()
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn read_request<S: AsyncRead + Unpin>(stream: &mut S) -> Option<Req> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let header_end = loop {
        let n = stream.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos;
        }
    };
    let head = String::from_utf8_lossy(&buf[..header_end]).into_owned();
    let mut lines = head.split("\r\n");
    let mut first = lines.next()?.split(' ');
    let method = first.next()?.to_string();
    let path = first.next()?.to_string();
    let headers: Vec<(String, String)> = lines
        .filter_map(|l| l.split_once(':'))
        .map(|(k, v)| (k.trim().to_string(), v.trim().to_string()))
        .collect();
    let len: usize = headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("content-length"))
        .and_then(|(_, v)| v.parse().ok())
        .unwrap_or(0);
    let mut body = buf[header_end + 4..].to_vec();
    while body.len() < len {
        let n = stream.read(&mut chunk).await.ok()?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..n]);
    }
    Some(Req {
        method,
        path,
        headers,
        body,
    })
}

fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        204 => "No Content",
        301 => "Moved Permanently",
        302 => "Found",
        303 => "See Other",
        307 => "Temporary Redirect",
        401 => "Unauthorized",
        500 => "Internal Server Error",
        503 => "Service Unavailable",
        _ => "Status",
    }
}

async fn write_reply<S: AsyncWrite + Unpin>(stream: &mut S, reply: Reply) -> bool {
    let mut reply = reply;
    loop {
        match reply {
            Reply::Delay(d, inner) => {
                tokio::time::sleep(d).await;
                reply = *inner;
            }
            Reply::Reset => return false,
            Reply::Http {
                status,
                headers,
                body,
            } => {
                let mut head = format!("HTTP/1.1 {status} {}\r\n", reason(status));
                for (k, v) in &headers {
                    head.push_str(&format!("{k}: {v}\r\n"));
                }
                head.push_str(&format!(
                    "Content-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                ));
                let _ = stream.write_all(head.as_bytes()).await;
                let _ = stream.write_all(&body).await;
                let _ = stream.flush().await;
                let _ = stream.shutdown().await;
                return true;
            }
            Reply::Sse { script, hang } => {
                let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n";
                if stream.write_all(head.as_bytes()).await.is_err() {
                    return true;
                }
                let _ = stream.flush().await;
                for (delay, chunk) in script {
                    tokio::time::sleep(delay).await;
                    if stream.write_all(chunk.as_bytes()).await.is_err() {
                        return true;
                    }
                    let _ = stream.flush().await;
                }
                if hang {
                    tokio::time::sleep(Duration::from_secs(3600)).await;
                }
                let _ = stream.shutdown().await;
                return true;
            }
        }
    }
}

/// HEAD responses carry headers only; a body would corrupt the next parse.
fn strip_head_body(req: &Req, reply: Reply) -> Reply {
    match (req.method.as_str(), reply) {
        (
            "HEAD",
            Reply::Http {
                status, headers, ..
            },
        ) => Reply::Http {
            status,
            headers,
            body: Vec::new(),
        },
        (_, r) => r,
    }
}

pub async fn serve(handler: impl Fn(&Req) -> Reply + Send + Sync + 'static) -> Server {
    serve_on("127.0.0.1:0", Arc::new(handler), None).await
}

pub async fn serve_tls(
    cert_chain_der: Vec<Vec<u8>>,
    key_der: Vec<u8>,
    handler: impl Fn(&Req) -> Reply + Send + Sync + 'static,
) -> Server {
    uptime_agent::install_crypto_provider();
    let certs = cert_chain_der
        .into_iter()
        .map(rustls::pki_types::CertificateDer::from)
        .collect();
    let key = rustls::pki_types::PrivateKeyDer::Pkcs8(key_der.into());
    let config = rustls::ServerConfig::builder()
        .with_no_client_auth()
        .with_single_cert(certs, key)
        .expect("server cert");
    serve_on(
        "127.0.0.1:0",
        Arc::new(handler),
        Some(tokio_rustls::TlsAcceptor::from(Arc::new(config))),
    )
    .await
}

async fn serve_on(bind: &str, handler: Handler, tls: Option<tokio_rustls::TlsAcceptor>) -> Server {
    let listener = TcpListener::bind(bind).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let log = Arc::new(Mutex::new(Vec::new()));
    let log2 = log.clone();
    let task = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                return;
            };
            let handler = handler.clone();
            let log = log2.clone();
            let tls = tls.clone();
            tokio::spawn(async move {
                match tls {
                    None => {
                        let mut stream = stream;
                        let Some(req) = read_request(&mut stream).await else {
                            return;
                        };
                        log.lock().unwrap().push(req.clone());
                        let r = strip_head_body(&req, handler(&req));
                        if !write_reply(&mut stream, r).await {
                            #[allow(deprecated)]
                            let _ = stream.set_linger(Some(Duration::ZERO));
                            drop(stream);
                        }
                    }
                    Some(acceptor) => {
                        let Ok(mut stream) = acceptor.accept(stream).await else {
                            return;
                        };
                        let Some(req) = read_request(&mut stream).await else {
                            return;
                        };
                        log.lock().unwrap().push(req.clone());
                        let r = strip_head_body(&req, handler(&req));
                        write_reply(&mut stream, r).await;
                    }
                }
            });
        }
    });
    Server { addr, log, task }
}

/// Certificates for TLS tests (rcgen).
pub struct TestPki {
    pub ca_der: Vec<u8>,
    pub leaf_der: Vec<u8>,
    pub leaf_key_der: Vec<u8>,
    pub leaf_not_after_unix: i64,
}

pub fn ca_signed_localhost() -> TestPki {
    use rcgen::{BasicConstraints, CertificateParams, DnType, IsCa, KeyPair};
    let ca_key = KeyPair::generate().unwrap();
    let mut ca_params = CertificateParams::new(Vec::<String>::new()).unwrap();
    ca_params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    ca_params
        .distinguished_name
        .push(DnType::CommonName, "Parity Test CA");
    let ca = ca_params.self_signed(&ca_key).unwrap();

    let leaf_key = KeyPair::generate().unwrap();
    let mut leaf_params =
        CertificateParams::new(vec!["localhost".to_string(), "127.0.0.1".to_string()]).unwrap();
    leaf_params
        .distinguished_name
        .push(DnType::CommonName, "localhost");
    let not_after = rcgen::date_time_ymd(2031, 6, 20);
    leaf_params.not_after = not_after;
    let leaf = leaf_params.signed_by(&leaf_key, &ca, &ca_key).unwrap();
    TestPki {
        ca_der: ca.der().to_vec(),
        leaf_der: leaf.der().to_vec(),
        leaf_key_der: leaf_key.serialize_der(),
        leaf_not_after_unix: not_after.unix_timestamp(),
    }
}

/// Self-signed, without CN, optionally already expired.
pub fn self_signed(expired: bool) -> TestPki {
    use rcgen::{CertificateParams, DnType, KeyPair};
    let key = KeyPair::generate().unwrap();
    let mut params =
        CertificateParams::new(vec!["localhost".to_string(), "127.0.0.1".to_string()]).unwrap();
    params.distinguished_name = rcgen::DistinguishedName::new();
    // Distinct subjects, so trusting one never shadows the other in path building.
    let org = if expired {
        "Parity Org"
    } else {
        "Parity Self-Signed Org"
    };
    params
        .distinguished_name
        .push(DnType::OrganizationName, org);
    params.distinguished_name.push(DnType::CountryName, "PL");
    if expired {
        params.not_before = rcgen::date_time_ymd(2020, 1, 1);
        params.not_after = rcgen::date_time_ymd(2021, 1, 1);
    }
    let not_after = params.not_after;
    let cert = params.self_signed(&key).unwrap();
    TestPki {
        ca_der: cert.der().to_vec(),
        leaf_der: cert.der().to_vec(),
        leaf_key_der: key.serialize_der(),
        leaf_not_after_unix: not_after.unix_timestamp(),
    }
}

/// UDP DNS responder: answers from `zone` (name -> records), NXDOMAIN otherwise.
pub struct DnsServer {
    pub addr: SocketAddr,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for DnsServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub fn a(ip: &str) -> RData {
    RData::A(ip.parse::<std::net::Ipv4Addr>().unwrap().into())
}
pub fn aaaa(ip: &str) -> RData {
    RData::AAAA(ip.parse::<std::net::Ipv6Addr>().unwrap().into())
}
pub fn cname(target: &str) -> RData {
    RData::CNAME(hickory_resolver::proto::rr::rdata::CNAME(
        Name::from_ascii(target).unwrap(),
    ))
}
pub fn ns(target: &str) -> RData {
    RData::NS(hickory_resolver::proto::rr::rdata::NS(
        Name::from_ascii(target).unwrap(),
    ))
}
pub fn mx(pref: u16, exchange: &str) -> RData {
    RData::MX(MX::new(pref, Name::from_ascii(exchange).unwrap()))
}
pub fn txt(chunks: &[&str]) -> RData {
    RData::TXT(TXT::new(chunks.iter().map(|s| s.to_string()).collect()))
}

pub async fn serve_dns(zone: HashMap<String, Vec<RData>>) -> DnsServer {
    let socket = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let addr = socket.local_addr().unwrap();
    let task = tokio::spawn(async move {
        let mut buf = [0u8; 2048];
        loop {
            let Ok((n, peer)) = socket.recv_from(&mut buf).await else {
                return;
            };
            let Ok(query) = Message::from_vec(&buf[..n]) else {
                continue;
            };
            let mut resp = Message::new();
            resp.set_id(query.id());
            resp.set_message_type(MessageType::Response);
            resp.set_recursion_desired(query.recursion_desired());
            resp.set_recursion_available(true);
            if let Some(q) = query.queries().first() {
                resp.add_query(q.clone());
                let qname = q.name().to_ascii().to_lowercase();
                let qname = qname.trim_end_matches('.').to_string();
                match zone.get(&qname) {
                    None => {
                        resp.set_response_code(ResponseCode::NXDomain);
                    }
                    Some(records) => {
                        for rdata in records {
                            let rtype = rdata.record_type();
                            if rtype == q.query_type() || rtype == RecordType::CNAME {
                                resp.add_answer(Record::from_rdata(
                                    q.name().clone(),
                                    60,
                                    rdata.clone(),
                                ));
                            }
                        }
                    }
                }
            }
            let _ = socket.send_to(&resp.to_vec().unwrap(), peer).await;
        }
    });
    DnsServer { addr, task }
}
