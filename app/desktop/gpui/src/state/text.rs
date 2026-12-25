//! What a failure or a notice says to a person.
use crate::{
    contract::{AppWarning, JobNotice, Provider, RemoteWarning},
    host::Host,
    state::preset,
    wire::Failure,
};
use serde_json::Value;

const HOST: Host = Host::OWN;

pub fn failure(failure: &Failure) -> String {
    match failure {
        Failure::Typed(error) => typed(error),
        Failure::Defect(_) => "Find3r hit an internal error. Try again.".into(),
        Failure::Interrupted => "The operation was stopped.".into(),
        Failure::Dead => "The Find3r service stopped.".into(),
        Failure::Mismatch(_) => "The Find3r service sent a reply this version cannot read.".into(),
    }
}

/// `detail` is sanitized by the contract, so it may be shown.
pub fn typed(error: &Value) -> String {
    let reason = error["reason"].as_str().unwrap_or_default();
    let text = match (error["_tag"].as_str().unwrap_or_default(), reason) {
        ("ProviderError", "access-denied") => "Access was denied by the storage provider.",
        ("ProviderError", "invalid-credential") => "The access key or secret is not valid.",
        ("ProviderError", "clock-skew") => HOST.pick(
            "This Mac's clock differs too much from the provider's.",
            "This PC's clock differs too much from the provider's.",
        ),
        ("ProviderError", "no-such-bucket") => "This bucket no longer exists.",
        ("ProviderError", "no-such-key") => "This item no longer exists.",
        ("ProviderError", "wrong-region") => "This bucket is in another region.",
        ("ProviderError", "throttled") => "The provider is limiting requests. Try again shortly.",
        ("ProviderError", "timeout") => "The provider did not answer in time.",
        ("ProviderError", "unreachable") => "The provider cannot be reached.",
        ("ProviderError", _) => "The storage provider refused the request.",
        ("RemoteNotFound", _) => "This remote no longer exists.",
        ("RemoteInvalid", "endpoint-blocked") => "This endpoint address is not allowed.",
        ("RemoteInvalid", "secret-required") => {
            "Enter the secret again. It is required after changing the endpoint, region or addressing."
        }
        ("RemoteInvalid", "in-use") => "A job still uses this remote.",
        // Said in full by the helper, because only it knows the name.
        ("RemoteInvalid", "bucket") => return error["detail"].as_str().unwrap_or_default().into(),
        ("RemoteInvalid", _) => "The remote's settings are not valid.",
        ("ObjectNotFound", _) => "This item no longer exists.",
        ("ObjectConflict", _) => "An item with this name already exists.",
        ("ObjectChanged", _) => "This item changed since it was listed.",
        ("ObjectUnaddressable", _) => "This item's name cannot be used safely.",
        ("ListingExpired" | "RevisionStale", _) => "This listing is out of date.",
        ("ManifestExpired", _) => "The selection is out of date. Select the items again.",
        ("JobNotFound", _) => "This job no longer exists.",
        ("JobRejected", "self-nesting") => "A folder cannot be put inside itself.",
        ("JobRejected", "same-object") => "The source and destination are the same item.",
        ("JobRejected", "duplicate-target") => "Two of the items would get the same name.",
        ("JobRejected", "name") => "This name cannot be used.",
        ("JobRejected", "key-too-long") => "The resulting name is too long.",
        ("JobRejected", "empty") => "There is nothing to do.",
        ("JobRejected", "unsafe-path") => "This path cannot be used safely.",
        ("JobRejected", "plan-expired" | "count-mismatch") => "The items changed. Start again.",
        ("JobRejected", "journal-damaged") => {
            "This job's record is damaged, so it can only be dismissed."
        }
        ("JobRejected", "remote-changed") => {
            "The remote now points at another server, so this job can only be dismissed."
        }
        ("JobRejected", _) => "The job cannot do that now.",
        ("UploadNotFound" | "UploadRejected", _) => "The upload could not be finished.",
        ("StateError", "full") => HOST.pick(
            "This Mac's disk is too full.",
            "This PC's disk is too full.",
        ),
        ("StateError", "locked") => "Another copy of Find3r is using the same data.",
        ("StateError", "key-missing" | "key-wrong" | "key-invalid" | "key-unavailable") => {
            "The key that protects your credentials is missing or wrong."
        }
        ("StateError", _) => HOST.pick(
            "Find3r could not read or write its data on this Mac.",
            "Find3r could not read or write its data on this PC.",
        ),
        _ => "The operation failed.",
    };
    match error["detail"].as_str().map(str::trim) {
        Some(detail) if !detail.is_empty() => format!("{text} ({detail})"),
        _ => text.into(),
    }
}

/// What went wrong, for whoever still has the form open.
pub fn connect(refusal: &Failure, provider: Provider, endpoint: &str) -> String {
    let advice = match refusal {
        Failure::Typed(error) if error["_tag"] == "ProviderError" => {
            preset::advice(error["reason"].as_str().unwrap_or_default())
        }
        _ => None,
    };
    let Some(advice) = advice else {
        return failure(refusal);
    };
    let url = url::Url::parse(endpoint).ok();
    let host = url.as_ref().and_then(|url| url.host_str());
    advice
        .replace("{provider}", &preset::of(provider).called)
        .replace("{host}", host.unwrap_or(endpoint))
}

pub fn notice(notice: JobNotice) -> &'static str {
    match notice {
        JobNotice::Race => {
            "The provider does not guard every step, so a change made by someone else at the same moment could be lost."
        }
        JobNotice::MetadataLoss => {
            "Tags, ACLs, versions and object lock are not carried to another remote."
        }
        JobNotice::VersionKept => "If the bucket keeps versions, older copies may remain.",
        JobNotice::NameCollision => HOST.pick(
            "Some names differ only by case or accents and would collide on this Mac.",
            "Some names differ only by upper and lower case and would collide on this PC.",
        ),
        JobNotice::NameFitted => "Some names are changed, because this disk cannot hold them.",
        JobNotice::Unaddressable => "Items with “.” or “..” in their path are left out.",
    }
}

pub fn remote_warning(warning: RemoteWarning) -> &'static str {
    match warning {
        RemoteWarning::PlainHttp => {
            "Plain HTTP: files travel unencrypted and can be read on the network."
        }
    }
}

/// The wording of `WarningText` in shared/config/app.config.ts.
pub fn app_warning(warning: AppWarning) -> &'static str {
    match warning {
        AppWarning::KeyBesideData => {
            "This key is stored beside the data it protects. Anyone who copies this volume can read the credentials."
        }
        AppWarning::KeychainUnavailable => {
            HOST.name("The macOS Keychain was unavailable at first setup, so the key is stored in a file only you can read.", "Windows Credential Manager was unavailable at first setup, so the key is stored in a file only you can read.", "The key is stored in a file only you can read.")
        }
        AppWarning::NoPassword => {
            "No operator password is set. Find3r only accepts connections from this machine."
        }
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_typed_failure_adds_its_sanitized_detail() {
        let error = json!({"_tag":"ProviderError","reason":"access-denied","detail":"ListObjectsV2","status":403});
        assert_eq!(
            failure(&Failure::Typed(error)),
            "Access was denied by the storage provider. (ListObjectsV2)"
        );
    }

    #[test]
    fn a_failed_connection_says_what_to_do_about_it() {
        let refused = |reason: &str| {
            let error = json!({"_tag":"ProviderError","reason":reason,"detail":"GET","status":403});
            connect(
                &Failure::Typed(error),
                Provider::Custom,
                "https://nas.local:9000",
            )
        };
        assert_eq!(
            refused("invalid-credential"),
            "The server did not accept this key. Copy both parts again."
        );
        assert_eq!(
            refused("unreachable"),
            "Find3r could not reach nas.local. Check the address and your internet connection."
        );
        assert_eq!(
            refused("throttled"),
            "The provider is limiting requests. Try again shortly. (GET)"
        );
        let why = "There is no bucket named “photo”.";
        let error = json!({"_tag":"RemoteInvalid","reason":"bucket","detail":why});
        assert_eq!(connect(&Failure::Typed(error), Provider::Aws, ""), why);
    }

    /// Everything this file can say that names the computer.
    fn local() -> Vec<String> {
        let typed = [
            ("ProviderError", "clock-skew"),
            ("StateError", "full"),
            ("StateError", "io"),
        ];
        let typed = typed.map(|(tag, reason)| typed_as(tag, reason));
        let notice = notice(JobNotice::NameCollision).to_owned();
        let warning = app_warning(AppWarning::KeychainUnavailable).to_owned();
        typed.into_iter().chain([notice, warning]).collect()
    }
    fn typed_as(tag: &str, reason: &str) -> String {
        typed(&json!({"_tag":tag,"reason":reason}))
    }

    #[test]
    fn texts_name_the_system_they_are_read_on() {
        let (own, other): (_, &[&str]) = match Host::OWN {
            Host::Mac => (["Mac", "macOS"], &["this PC", "Windows"]),
            Host::Windows => (["PC", "Windows"], &["Mac", "macOS"]),
            // There the key has no other place, so its text names no system.
            Host::Linux => (["PC", "The key is"], &["Mac", "macOS", "Windows"]),
        };
        for text in local() {
            let text = text.replace("This PC", "this PC");
            assert!(own.iter().any(|name| text.contains(name)), "{text}");
            assert!(!other.iter().any(|name| text.contains(name)), "{text}");
        }
    }

    #[test]
    fn internal_text_is_never_shown() {
        for hidden in [
            Failure::Defect("at /Users/x/server.ts secret=abc".into()),
            Failure::Mismatch("missing field `row`".into()),
        ] {
            let text = failure(&hidden);
            assert!(
                !text.contains("secret") && !text.contains("field"),
                "{text}"
            );
        }
    }
}
