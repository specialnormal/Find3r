//! Rules of the remote form. The helper checks everything again.
use crate::contract::{Addressing, Credential, PRESET, Provider, RemoteDraft, RemoteSetting};

/// The preset's address in this region. Braces that are left are for the user to fill in.
pub fn endpoint_of(provider: Provider, region: &str) -> String {
    let preset = PRESET.iter().find(|preset| preset.0 == provider);
    preset.map_or_else(String::new, |preset| {
        preset.2.replace("{region}", region.trim())
    })
}

#[derive(Clone)]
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
    /// `saved` is the stored setting when editing. A stored credential may be kept only
    /// while the address it is sent to stays the same.
    pub fn check(&self, saved: Option<&RemoteSetting>) -> Result<RemoteDraft, &'static str> {
        let setting = RemoteSetting {
            id: self.id.clone(),
            name: self.name.trim().into(),
            provider: self.provider,
            endpoint: self.endpoint.trim().trim_end_matches('/').into(),
            region: self.region.trim().into(),
            addressing: self.addressing,
            bucket: self
                .bucket
                .split([',', ' ', '\n', '\t'])
                .filter(|name| !name.is_empty())
                .map(str::to_owned)
                .collect(),
        };
        if setting.name.is_empty() {
            return Err("Enter a name.");
        }
        let host = setting
            .endpoint
            .strip_prefix("https://")
            .or_else(|| setting.endpoint.strip_prefix("http://"));
        match host {
            None => return Err("The endpoint must start with https:// or http://."),
            Some("") => return Err("Enter the endpoint's host."),
            Some(host) if host.contains(['{', '}']) => {
                return Err("Replace the part of the endpoint in braces.");
            }
            Some(host) if host.contains(['@', '?', '#', ' ']) => {
                return Err("The endpoint may only hold a host and a port.");
            }
            Some(_) => {}
        }
        if setting.region.is_empty() {
            return Err("Enter a region.");
        }
        let (access, secret, token) = (self.access.trim(), self.secret.trim(), self.token.trim());
        let credential = match (access.is_empty(), secret.is_empty()) {
            (false, false) => Some(Credential {
                access_key_id: access.into(),
                secret_access_key: secret.into(),
                session_token: (!token.is_empty()).then(|| token.into()),
            }),
            (true, true) if token.is_empty() => None,
            _ => return Err("Enter both the access key and the secret."),
        };
        if credential.is_none() {
            let same = saved.is_some_and(|saved| {
                saved.endpoint == setting.endpoint
                    && saved.region == setting.region
                    && saved.addressing == setting.addressing
            });
            if !same {
                return Err(if saved.is_some() {
                    "Enter the access key and secret again, because the address changed."
                } else {
                    "Enter the access key and the secret."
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
