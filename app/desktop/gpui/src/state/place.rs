//! Where a window can be, and how a percent-encoded key reads.

/// `prefix` is the wire form: empty for the bucket root, else ending in `/`.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Place {
    pub remote: String,
    /// `None` shows the remote's buckets.
    pub bucket: Option<String>,
    pub prefix: String,
}

impl Place {
    pub fn remote(remote: &str) -> Self {
        Self {
            remote: remote.into(),
            bucket: None,
            prefix: String::new(),
        }
    }
    pub fn bucket(remote: &str, bucket: &str) -> Self {
        Self {
            bucket: Some(bucket.into()),
            ..Self::remote(remote)
        }
    }
    pub fn folder(&self, prefix: &str) -> Self {
        Self {
            prefix: prefix.into(),
            ..self.clone()
        }
    }
    pub fn parent(&self) -> Option<Self> {
        self.bucket.as_ref()?;
        Some(if self.prefix.is_empty() {
            Self::remote(&self.remote)
        } else {
            self.folder(parent(&self.prefix))
        })
    }
    /// Every place from the remote down to here, as columns show them.
    pub fn chain(&self) -> Vec<Self> {
        let mut chain: Vec<_> = std::iter::successors(Some(self.clone()), Self::parent).collect();
        chain.reverse();
        chain
    }
    /// The key of the row that leads here, in the place above.
    pub fn door(&self) -> Option<String> {
        let bucket = self.bucket.as_ref()?;
        Some(if self.prefix.is_empty() {
            format!("{bucket}/")
        } else {
            self.prefix.clone()
        })
    }
    /// The place behind a folder's or a bucket's row.
    pub fn inside(&self, key: &str) -> Self {
        match self.bucket {
            Some(_) => self.folder(key),
            None => Self::bucket(&self.remote, key.strip_suffix('/').unwrap_or(key)),
        }
    }
    /// The bucket, then each folder down to here.
    pub fn trail(&self) -> Vec<(String, Self)> {
        let Some(bucket) = &self.bucket else {
            return Vec::new();
        };
        let root = (bucket.clone(), self.folder(""));
        let folder = self.prefix.match_indices('/').map(|(at, _)| {
            let prefix = &self.prefix[..=at];
            (name(prefix), self.folder(prefix))
        });
        std::iter::once(root).chain(folder).collect()
    }
    /// `None` at the remote's root, where only the remote knows its name.
    pub fn title(&self) -> Option<String> {
        self.trail().pop().map(|(title, _)| title)
    }
}

pub fn parent(wire: &str) -> &str {
    let body = wire.strip_suffix('/').unwrap_or(wire);
    &body[..body.rfind('/').map_or(0, |at| at + 1)]
}

/// The readable last segment. For display only: bytes that are not UTF-8 are lost.
pub fn name(wire: &str) -> String {
    let body = wire.strip_suffix('/').unwrap_or(wire);
    decode(&body[body.rfind('/').map_or(0, |at| at + 1)..])
}

/// Whether files to this address can be read on the network. The rule of `IsPlain` in client/usecase/remote.usecase.ts.
pub fn is_exposed(endpoint: &str) -> bool {
    let Ok(address) = url::Url::parse(endpoint) else {
        return false;
    };
    let local = match address.host() {
        Some(url::Host::Domain(host)) => host == "localhost" || host.ends_with(".localhost"),
        Some(url::Host::Ipv4(host)) => host.is_loopback(),
        Some(url::Host::Ipv6(host)) => host.is_loopback(),
        None => false,
    };
    address.scheme() == "http" && !local
}

/// The wire form of typed text: UTF-8, percent-encoded, with `/` and unreserved characters left plain.
pub fn encode(text: &str) -> String {
    let mut wire = String::with_capacity(text.len());
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-._~/".contains(&byte) {
            wire.push(char::from(byte));
        } else {
            wire += &format!("%{byte:02X}");
        }
    }
    wire
}

pub fn decode(wire: &str) -> String {
    let mut byte = Vec::with_capacity(wire.len());
    let raw = wire.as_bytes();
    let hex = |at: usize| {
        let digit = |at: usize| char::from(*raw.get(at)?).to_digit(16);
        u8::try_from(digit(at)? * 16 + digit(at + 1)?).ok()
    };
    let mut at = 0;
    while at < raw.len() {
        match hex(at + 1).filter(|_| raw[at] == b'%') {
            Some(value) => {
                byte.push(value);
                at += 3
            }
            None => {
                byte.push(raw[at]);
                at += 1
            }
        }
    }
    String::from_utf8_lossy(&byte).into_owned()
}

#[cfg(test)]
mod test {
    use super::*;

    #[test]
    fn plain_http_is_safe_on_this_computer_only() {
        for exposed in [
            "http://nas.local:9000",
            "HTTP://nas.local",
            "http://localhost.evil.test",
            "http://127.0.0.1.evil.test",
            "http://localhost@evil.test",
            "http://192.168.1.2:9000",
        ] {
            assert!(is_exposed(exposed), "{exposed}");
        }
        for safe in [
            "http://localhost:9000",
            "http://nas.localhost",
            "http://LOCALHOST",
            "http://127.9.9.9:9000",
            "http://[::1]:9000",
            "https://nas.local",
            "nas",
            "",
        ] {
            assert!(!is_exposed(safe), "{safe}");
        }
    }

    #[test]
    fn reads_wire_keys_like_the_shared_contract() {
        // Cases from shared/dto/key.dto.test.ts.
        assert_eq!(decode("%E0%B8%81/%F0%9F%98%80"), "ก/😀");
        assert_eq!(decode("%FF"), "\u{FFFD}");
        assert_eq!(decode("100%"), "100%");
        assert_eq!(encode("ก/😀 a-b_c.d~"), "%E0%B8%81/%F0%9F%98%80%20a-b_c.d~");
        assert_eq!(name("a/b%20c/"), "b c");
        assert_eq!(name("a/b.txt"), "b.txt");
        assert_eq!(parent("a/b/"), "a/");
        assert_eq!(parent("a/b.txt"), "a/");
        assert_eq!(parent("b.txt"), "");
    }

    #[test]
    fn goes_up_from_a_folder_to_the_bucket_to_the_remote() {
        let deep = Place::bucket("r", "photo").folder("2026/may/");
        let up = deep.parent().unwrap();
        assert_eq!(up.prefix, "2026/");
        let root = up.parent().unwrap();
        assert_eq!(root, Place::bucket("r", "photo"));
        assert_eq!(root.parent(), Some(Place::remote("r")));
        assert_eq!(Place::remote("r").parent(), None);
    }

    #[test]
    fn the_columns_of_a_place_lead_from_the_remote_through_each_door() {
        let deep = Place::bucket("r", "photo").folder("2026/may/");
        let chain = deep.chain();
        assert_eq!(
            chain,
            [
                Place::remote("r"),
                Place::bucket("r", "photo"),
                Place::bucket("r", "photo").folder("2026/"),
                deep.clone(),
            ]
        );
        let door: Vec<_> = chain.iter().map(Place::door).collect();
        assert_eq!(
            door,
            [None, Some("photo/"), Some("2026/"), Some("2026/may/")]
                .map(|key| key.map(String::from))
        );
        assert_eq!(chain[0].inside("photo/"), chain[1]);
        assert_eq!(chain[2].inside("2026/may/"), deep);
    }

    #[test]
    fn the_trail_names_every_step_including_empty_segments() {
        let place = Place::bucket("r", "photo").folder("%E0%B8%81//x/");
        let trail = place.trail();
        let title: Vec<_> = trail.iter().map(|(title, _)| title.as_str()).collect();
        assert_eq!(title, ["photo", "ก", "", "x"]);
        assert_eq!(trail[2].1.prefix, "%E0%B8%81//");
        assert_eq!(place.title().unwrap(), "x");
    }
}
