//! No API token, cookie, referrer or trace header. Never log a redirect URL.
use super::{Issue, Result, Source};
use reqwest::{Client, StatusCode, redirect::Policy};
use std::time::Duration;
use url::Url;

pub(super) struct Github;

fn https(url: &Url, host: &str) -> bool {
    url.scheme() == "https"
        && url.host_str() == Some(host)
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
}

impl Source for Github {
    fn get(
        &self,
        address: &str,
        limit: u64,
        stopped: &dyn Fn() -> bool,
        write: &mut dyn FnMut(&[u8]) -> Result<()>,
    ) -> Result<()> {
        let url = Url::parse(address).map_err(|_| Issue::Invalid)?;
        let package = https(&url, "github.com")
            && url
                .path()
                .starts_with("/specialnormal/Find3r/releases/download/");
        let document = https(&url, "raw.githubusercontent.com")
            && matches!(
                url.path(),
                "/specialnormal/Find3r/desktop-updates/main.json"
                    | "/specialnormal/Find3r/desktop-updates/edge.json"
            );
        if (!package && !document) || url.query().is_some() {
            return Err(Issue::Invalid);
        }
        transfer(stopped, async {
            let client = Client::builder()
                .https_only(true)
                .referer(false)
                .no_gzip()
                .no_deflate()
                .no_brotli()
                .no_zstd()
                .connect_timeout(Duration::from_secs(10))
                .read_timeout(Duration::from_secs(20))
                .timeout(Duration::from_secs(if package { 900 } else { 15 }))
                .redirect_policy(Policy::custom(move |attempt| {
                    if package
                        && attempt.previous().len() == 1
                        && https(attempt.url(), "release-assets.githubusercontent.com")
                    {
                        attempt.follow()
                    } else {
                        attempt.stop()
                    }
                }))
                .build()
                .map_err(|_| Issue::Unreachable)?;
            let mut response = client
                .get(url)
                .send()
                .await
                .map_err(|_| Issue::Unreachable)?;
            if response.status() != StatusCode::OK {
                return Err(Issue::Unreachable);
            }
            if response
                .content_length()
                .is_some_and(|size| size > limit || (package && size != limit))
            {
                return Err(Issue::Invalid);
            }
            let mut received = 0;
            while let Some(bytes) = response.chunk().await.map_err(|_| Issue::Unreachable)? {
                received += super::length(bytes.len())?;
                if received > limit {
                    return Err(Issue::Invalid);
                }
                write(&bytes)?;
            }
            Ok(())
        })
    }
}

// Construct inside the dedicated thread, after consent. A slow network never holds a UI task.
pub(super) fn transfer(
    stopped: &dyn Fn() -> bool,
    request: impl Future<Output = Result<()>>,
) -> Result<()> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|_| Issue::Unreachable)?;
    let result = runtime.block_on(async {
        // Keep the same future across timeouts. Cancellation also interrupts DNS and stalled headers.
        let mut request = std::pin::pin!(request);
        while !stopped() {
            if let Ok(result) = tokio::time::timeout(Duration::from_millis(50), &mut request).await
            {
                return result;
            }
        }
        Err(Issue::Stopped)
    });
    runtime.shutdown_background();
    result
}
