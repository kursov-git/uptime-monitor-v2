//! SSRF guard on every redirect hop and connection, not only on the monitor
//! URL checked up front. Mirrors packages/checker/test/ssrf-guard.test.ts.

mod support;

use std::time::Duration;

use cookie_store::CookieStore;
use support::*;
use uptime_agent::checker::http::{axios_call, build_client, AxiosRequest};
use uptime_agent::checker::netutil::{self, BLOCKED_TARGET_CODE};

fn get(url: String, allow_private_targets: bool) -> AxiosRequest {
    AxiosRequest {
        method: "GET".into(),
        url,
        headers: Vec::new(),
        data: None,
        timeout_ms: Some(5000),
        follow_redirects: true,
        allow_private_targets,
    }
}

// TS: 'refuses a redirect to a private IP literal and does not retry'.
#[tokio::test]
async fn redirect_to_private_ip_literal_is_refused_without_retry() {
    uptime_agent::install_crypto_provider();
    let internal = serve(|_| reply(200, "ok")).await;
    let target = internal.url("/secret");
    let entry = serve(move |_| reply_with(302, &[("Location", target.as_str())], b"")).await;
    let client = build_client(&[], false);

    let err = axios_call(
        &client,
        &mut CookieStore::default(),
        &get(entry.url("/"), false),
        &mut Duration::default(),
    )
    .await
    .unwrap_err();

    assert_eq!(err.code.as_deref(), Some(BLOCKED_TARGET_CODE));
    assert_eq!(
        err.message,
        "Redirected request failed: redirect target is not allowed: loopback"
    );
    assert_eq!(internal.requests().len(), 0);
    assert_eq!(entry.requests().len(), 1);
}

// TS: 'refuses a redirect to a name that resolves to a private address'.
// `localhost` itself is a blocked hostname, so the name is requested directly:
// what is under test is the resolver guard every hop goes through.
#[tokio::test]
async fn name_resolving_to_private_address_is_refused_at_connect() {
    uptime_agent::install_crypto_provider();
    let internal = serve(|_| reply(200, "ok")).await;
    let client = build_client(&[], false);
    let url = format!("http://localhost:{}/secret", internal.addr.port());

    let err = axios_call(
        &client,
        &mut CookieStore::default(),
        &get(url, false),
        &mut Duration::default(),
    )
    .await
    .unwrap_err();

    assert_eq!(err.code.as_deref(), Some(BLOCKED_TARGET_CODE));
    assert!(
        err.message
            .starts_with("connection target resolves to a disallowed address: "),
        "{}",
        err.message
    );
    assert!(err.message.ends_with("(loopback)"), "{}", err.message);
    assert_eq!(internal.requests().len(), 0);
}

// TS: 'follows private redirects when private targets are allowed'.
#[tokio::test]
async fn private_redirect_is_followed_when_allowed() {
    uptime_agent::install_crypto_provider();
    let internal = serve(|_| reply(200, "ok")).await;
    let target = internal.url("/secret");
    let entry = serve(move |_| reply_with(302, &[("Location", target.as_str())], b"")).await;
    let client = build_client(&[], true);

    let response = axios_call(
        &client,
        &mut CookieStore::default(),
        &get(entry.url("/"), true),
        &mut Duration::default(),
    )
    .await
    .unwrap();

    assert_eq!(response.status, 200);
    assert_eq!(internal.requests().len(), 1);
}

// TCP checks and the TLS-snapshot fallback connect through netutil::connect.
#[tokio::test]
async fn socket_connect_refuses_names_resolving_to_private_addresses() {
    let internal = serve(|_| reply(200, "ok")).await;
    let port = internal.addr.port();

    let err = netutil::connect("localhost", port, false)
        .await
        .unwrap_err();
    assert!(
        err.starts_with("connection target resolves to a disallowed address: "),
        "{err}"
    );

    assert!(netutil::connect("localhost", port, true).await.is_ok());
}
