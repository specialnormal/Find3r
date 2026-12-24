//! Rules of the remote form. The helper checks everything again.
use super::preset::{self, Ask};
use crate::contract::{Addressing, Credential, Provider, RemoteDraft, RemoteSetting};
use url::Url;

const CLOUDFLARE: &str = ".r2.cloudflarestorage.com";

/// A bare host gets its scheme, and a Cloudflare account ID its host.
fn address(provider: Provider, typed: &str) -> String {
    let text = typed.trim().trim_end_matches('/');
    let account = text.len() == 32 && text.chars().all(|c| c.is_ascii_hexdigit());
    if provider == Provider::CloudflareR2 && account {
        return format!("https://{text}{CLOUDFLARE}");
    }
    if text.is_empty() || text.contains("://") {
        return text.into();
    }
    format!("https://{text}")
}
fn names(text: &str) -> impl Iterator<Item = &str> {
    text.split(|c: char| c == ',' || c.is_whitespace())
        .filter(|name| !name.is_empty())
}
fn is_bucket(name: &str) -> bool {
    let plain = |c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-');
    (2..=255).contains(&name.len())
        && name.starts_with(|c: char| c.is_ascii_alphanumeric())
        && name.chars().all(plain)
}

#[derive(Clone, PartialEq)]
pub struct Draft {
    pub id: String,
    pub name: String,
    pub provider: Provider,
    pub endpoint: String,
    pub region: String,
    pub addressing: Addressing,
    /// Bucket names separated by commas, spaces or lines.
    pub bucket: String,
    pub access: String,
    pub secret: String,
    pub token: String,
}

impl Draft {
    /// `TidyForm` of the web app: makes what people paste into what is meant. An address that is `saved` already stays
    /// as it is and keeps its region, or a new name alone would ask for the key again.
    pub fn tidy(mut self, saved: Option<&str>) -> Self {
        self.endpoint = match saved {
            Some(saved) if self.endpoint.trim() == saved => saved.into(),
            _ => address(self.provider, &self.endpoint),
        };
        let is_saved = saved == Some(&self.endpoint);
        self.region = self.region.trim().into();
        let host = Url::parse(&self.endpoint)
            .ok()
            .and_then(|url| url.host_str().map(str::to_owned))
            .unwrap_or_default();
        if !is_saved && host.ends_with(CLOUDFLARE) {
            self.split_bucket();
        }
        let region = host
            .strip_prefix("s3.")
            .and_then(|rest| rest.strip_suffix(".backblazeb2.com"));
        if let Some(region) = region.filter(|_| !is_saved) {
            self.region = region.into();
        }
        self.name = match self.name.trim() {
            "" if self.provider == Provider::Custom && !host.is_empty() => host,
            "" => preset::of(self.provider).label.clone(),
            name => name.into(),
        };
        self
    }
    /// The address that Cloudflare shows for a bucket ends in its name.
    fn split_bucket(&mut self) {
        let Some(start) = self.endpoint.find("://").map(|at| at + 3) else {
            return;
        };
        let Some((host, name)) = self.endpoint[start..].split_once('/') else {
            return;
        };
        if name.is_empty() || name.contains(['/', '?', '#']) {
            return;
        }
        if !names(&self.bucket).any(|one| one == name) {
            self.bucket = match self.bucket.trim() {
                "" => name.into(),
                other => format!("{other}, {name}"),
            };
        }
        self.endpoint.truncate(start + host.len());
    }

    /// Whether something that is not asked for differs from what the provider needs, so that it has to be seen.
    pub fn has_own(&self) -> bool {
        let preset = preset::of(self.provider);
        self.addressing != preset.addressing
            || !self.token.trim().is_empty()
            || !preset.asks(Ask::Endpoint) && self.endpoint != preset.endpoint(&self.region)
            || !preset.asks(Ask::Region)
                && self.region != preset.region
                && self.region != self.clone().tidy(None).region
    }

    /// `saved` is the stored setting when editing. A stored credential may be kept only
    /// while the address it is sent to stays the same.
    pub fn check(&self, saved: Option<&RemoteSetting>) -> Result<RemoteDraft, String> {
        let setting = RemoteSetting {
            id: self.id.clone(),
            name: self.name.trim().into(),
            provider: self.provider,
            endpoint: match self.endpoint.trim() {
                same if saved.is_some_and(|saved| saved.endpoint == same) => same.into(),
                other => other.trim_end_matches('/').into(),
            },
            region: self.region.trim().into(),
            addressing: self.addressing,
            bucket: names(&self.bucket).map(str::to_owned).collect(),
        };
        if setting.name.is_empty() {
            return Err("Enter a name.".into());
        }
        if setting.endpoint.contains(['{', '}']) {
            return Err("Replace the part in braces with your own.".into());
        }
        let whole = Url::parse(&setting.endpoint).is_ok_and(|url| {
            matches!(url.scheme(), "http" | "https")
                && url.username().is_empty()
                && url.password().is_none()
        });
        if !whole || setting.endpoint.contains(['?', '#', ' ']) {
            return Err(
                "Enter an address such as https://s3.example.com, without a user name, “?” or “#”."
                    .into(),
            );
        }
        if setting.region.is_empty() {
            return Err("Enter a region.".into());
        }
        if let Some(wrong) = setting.bucket.iter().find(|name| !is_bucket(name)) {
            return Err(format!("“{wrong}” is not a bucket name."));
        }
        let (access, secret, token) = (self.access.trim(), self.secret.trim(), self.token.trim());
        let credential = match (access.is_empty(), secret.is_empty()) {
            (false, false) => Some(Credential {
                access_key_id: access.into(),
                secret_access_key: secret.into(),
                session_token: (!token.is_empty()).then(|| token.into()),
            }),
            (true, true) if token.is_empty() => None,
            _ => return Err("Enter both the access key and the secret.".into()),
        };
        if credential.is_none() {
            let same = saved.is_some_and(|saved| {
                saved.endpoint == setting.endpoint
                    && saved.region == setting.region
                    && saved.addressing == setting.addressing
            });
            if !same {
                return Err(if saved.is_some() {
                    "The connection has changed. Enter the key again.".into()
                } else {
                    "Enter the access key and the secret.".into()
                });
            }
        }
        Ok(RemoteDraft {
            setting,
            credential,
        })
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use std::collections::HashMap;

    fn draft() -> Draft {
        Draft {
            id: "id".into(),
            name: " Home ".into(),
            provider: Provider::Minio,
            endpoint: "http://nas:9000/".into(),
            region: "us-east-1".into(),
            addressing: Addressing::Path,
            bucket: "photo, video\nbackup".into(),
            access: "AK".into(),
            secret: "SK".into(),
            token: String::new(),
        }
    }

    #[test]
    fn a_saved_address_stays_as_it_is_so_that_a_new_name_needs_no_key() {
        let mut saved = draft().check(None).ok().unwrap().setting;
        saved.endpoint = "http://nas:9000/".into();
        let mut renamed = draft().tidy(Some(&saved.endpoint));
        assert_eq!(renamed.endpoint, saved.endpoint);
        (renamed.access, renamed.secret) = Default::default();
        let sent = renamed.check(Some(&saved)).ok().unwrap();
        assert_eq!(
            (sent.setting.endpoint, sent.credential.is_none()),
            (saved.endpoint, true)
        );
    }

    #[test]
    fn a_complete_form_is_tidied() {
        let ready = draft().check(None).ok().unwrap();
        assert_eq!(ready.setting.name, "Home");
        assert_eq!(ready.setting.endpoint, "http://nas:9000");
        assert_eq!(ready.setting.bucket, ["photo", "video", "backup"]);
        let wire = serde_json::to_value(&ready).unwrap();
        assert_eq!(
            wire["credential"],
            serde_json::json!({"accessKeyId":"AK","secretAccessKey":"SK"})
        );
    }

    #[derive(serde::Deserialize)]
    struct Vector {
        name: String,
        from: HashMap<String, String>,
        saved: Option<String>,
        to: HashMap<String, String>,
    }

    #[test]
    fn what_was_pasted_is_understood_as_on_the_web() {
        let record: serde_json::Value =
            serde_json::from_str(include_str!("../../../../parity/provider.json")).unwrap();
        let vector: Vec<Vector> = serde_json::from_value(record["vector"].clone()).unwrap();
        assert!(vector.len() > 10);
        for Vector {
            name,
            mut from,
            saved,
            to,
        } in vector
        {
            let typed = Draft {
                name: from["name"].clone(),
                provider: serde_json::from_value(from["provider"].clone().into()).unwrap(),
                endpoint: from["endpoint"].clone(),
                region: from["region"].clone(),
                bucket: from["bucket"].clone(),
                ..draft()
            };
            let tidy = typed.tidy(saved.as_deref());
            from.extend(to);
            let read = [&tidy.name, &tidy.endpoint, &tidy.region, &tidy.bucket];
            let wanted = ["name", "endpoint", "region", "bucket"].map(|key| &from[key]);
            assert_eq!(read, wanted, "{name}");
        }
    }

    #[test]
    fn only_what_differs_from_the_provider_is_unfolded() {
        let fresh = |provider: Provider| {
            let preset = preset::of(provider);
            Draft {
                provider,
                endpoint: preset.endpoint(&preset.region),
                region: preset.region.clone(),
                addressing: preset.addressing,
                ..draft()
            }
        };
        for preset in preset::all() {
            assert!(!fresh(preset.provider).has_own(), "{}", preset.label);
        }
        let mut amazon = fresh(Provider::Aws);
        amazon.addressing = Addressing::Path;
        assert!(amazon.has_own());
        amazon = fresh(Provider::Aws);
        amazon.endpoint = "https://proxy.example.com".into();
        assert!(amazon.has_own());
        amazon = fresh(Provider::Aws);
        amazon.token = "TOKEN".into();
        assert!(amazon.has_own());
        let mut backblaze = fresh(Provider::BackblazeB2);
        backblaze.endpoint = "https://s3.eu-central-003.backblazeb2.com".into();
        backblaze.region = "eu-central-003".into();
        assert!(!backblaze.has_own());
        backblaze.region = "elsewhere".into();
        assert!(backblaze.has_own());
    }

    #[test]
    fn a_wrong_bucket_name_is_named() {
        let mut bad = draft();
        bad.bucket = "photo, my/video".into();
        assert_eq!(
            bad.check(None).err().as_deref(),
            Some("“my/video” is not a bucket name.")
        );
    }

    #[test]
    fn editing_keeps_the_stored_credential_only_at_the_same_address() {
        let saved = draft().check(None).ok().unwrap().setting;
        let mut edit = draft();
        edit.access.clear();
        edit.secret.clear();
        edit.name = "NAS".into();
        let wire = serde_json::to_value(edit.check(Some(&saved)).ok().unwrap()).unwrap();
        assert!(wire.get("credential").is_none());
        assert!(edit.check(None).is_err());
        edit.region = "garage".into();
        assert!(edit.check(Some(&saved)).is_err());
    }

    #[test]
    fn a_preset_placeholder_or_a_credential_in_the_address_is_refused() {
        for endpoint in [
            "",
            "nas:9000",
            "https://",
            "http://{host}:9000",
            "https://a:b@nas",
        ] {
            let mut bad = draft();
            bad.endpoint = endpoint.into();
            assert!(bad.check(None).is_err(), "{endpoint}");
        }
        let mut half = draft();
        half.secret.clear();
        assert!(half.check(None).is_err());
    }
}
