//! The shared contract as this window uses it: `shared/config`, `shared/dto` and the
//! `FinderRpc` call names. Nothing else in the crate knows a wire name.
use crate::state::{listing, place::Place};
use serde::{Deserialize, Serialize, de::IgnoredAny};
use std::collections::BTreeMap;

/// Rows per `ListingWindow` reply, and keys per explicit selection.
pub const PICK_LIMIT: usize = 1_000;
pub const EXCEPT_LIMIT: usize = 1_000;

macro_rules! choice {
    ($(#[$meta:meta])* $name:ident { $($(#[$note:meta])* $variant:ident),* $(,)? }) => {
        $(#[$meta])*
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
        #[serde(rename_all = "kebab-case")]
        pub enum $name { $($(#[$note])* $variant),* }
    };
}

/// Everything a person can do in either app: `shared/config/feature.config.ts`.
macro_rules! feature {
    ($($name:ident),* $(,)?) => {
        choice!(Feature { $($name),* });
        impl Feature {
            pub const ALL: &[Self] = &[$(Self::$name),*];
        }
    };
}
feature!(
    Open,
    OpenApp,
    Parent,
    History,
    PathBar,
    Sidebar,
    SidebarToggle,
    RemotePage,
    Reload,
    BucketReload,
    LoadMore,
    Restore,
    Reconnect,
    ViewIcon,
    ViewList,
    ViewColumn,
    ViewGallery,
    ViewOption,
    IconSize,
    ItemInfo,
    ColumnDetail,
    Sort,
    Group,
    Select,
    SelectRange,
    SelectAll,
    Clear,
    TypeAhead,
    Filter,
    SearchPrefix,
    NewFolder,
    Rename,
    RenameLeave,
    Delete,
    Copy,
    Move,
    DragRow,
    Upload,
    UploadDrop,
    UploadFolder,
    UploadReselect,
    Download,
    DownloadFolder,
    DownloadAll,
    Look,
    LookPdf,
    LookAudio,
    LookVideo,
    GalleryPreview,
    ImageGuard,
    Info,
    InfoFollow,
    JobPanel,
    JobControl,
    JobConflict,
    JobDetail,
    RemoteAdd,
    RemoteEdit,
    RemoteRemove,
    SignIn,
    Window,
);
choice!(SortField {
    Name,
    Size,
    Modified,
    Kind
});
choice!(GroupField {
    None,
    Name,
    Kind,
    Modified,
    Size
});
choice!(SortOrder {
    Ascending,
    Descending
});
choice!(ViewMode {
    Icon,
    List,
    Column,
    Gallery
});
choice!(IconSize {
    Small,
    Medium,
    Large
});
choice!(ListingPhase {
    Loading,
    Idle,
    Paused,
    Full,
    Crowded,
    Complete,
    Failed
});
choice!(JobKind {
    Copy,
    Move,
    Rename,
    Delete,
    Upload,
    UploadPath,
    DownloadPath
});
choice!(JobState {
    Planned,
    Queued,
    Running,
    Waiting,
    Succeeded,
    Failed,
    Canceled,
    Interrupted
});
choice!(JobPhase { Transfer, Delete });
choice!(JobAction {
    Cancel,
    Resume,
    Dismiss,
    Resolve,
    // Only for browser uploads, which this window never has.
    Reselect
});
choice!(JobNotice {
    Race,
    MetadataLoss,
    VersionKept,
    NameCollision,
    NameFitted,
    Unaddressable
});
choice!(ConflictPolicy {
    Ask,
    KeepBoth,
    Replace,
    Skip
});
choice!(ConflictChoice {
    KeepBoth,
    Replace,
    Skip
});
choice!(Addressing { Path, VirtualHost });
choice!(RemoteWarning {
    PlainHttp,
    BucketListDenied
});
choice!(AppWarning {
    KeyBesideData,
    KeychainUnavailable,
    NoPassword
});
choice!(PreviewBound {
    /// The whole object, which Open in App needs.
    None,
    Look,
    /// Only what `Preview::automatic` allows.
    Gallery
});
choice!(PreviewKind {
    Image,
    Text,
    Pdf,
    Audio,
    Video,
    None
});

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Provider {
    Aws,
    #[serde(rename = "cloudflare-r2")]
    CloudflareR2,
    #[serde(rename = "backblaze-b2")]
    BackblazeB2,
    Wasabi,
    Minio,
    Garage,
    Custom,
}

/// Form defaults: label, endpoint, region, addressing.
pub type Preset = (
    Provider,
    &'static str,
    &'static str,
    &'static str,
    Addressing,
);
pub const PRESET: [Preset; 7] = {
    use {Addressing::*, Provider::*};
    [
        (
            Aws,
            "Amazon S3",
            "https://s3.{region}.amazonaws.com",
            "us-east-1",
            VirtualHost,
        ),
        (
            CloudflareR2,
            "Cloudflare R2",
            "https://{account}.r2.cloudflarestorage.com",
            "auto",
            Path,
        ),
        (
            BackblazeB2,
            "Backblaze B2",
            "https://s3.{region}.backblazeb2.com",
            "us-west-004",
            Path,
        ),
        (
            Wasabi,
            "Wasabi",
            "https://s3.{region}.wasabisys.com",
            "us-east-1",
            Path,
        ),
        (Minio, "MinIO", "http://{host}:9000", "us-east-1", Path),
        (Garage, "Garage", "http://{host}:3900", "garage", Path),
        (Custom, "Other S3", "https://", "us-east-1", Path),
    ]
};

#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct Moment {
    pub epoch: i64,
    pub label: String,
}

// Status

#[derive(Clone, Debug, Deserialize)]
pub struct AppStatus {
    pub version: String,
    pub warning: Vec<AppWarning>,
}

// Remotes

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RemoteSetting {
    pub id: String,
    pub name: String,
    pub provider: Provider,
    pub endpoint: String,
    pub region: String,
    pub addressing: Addressing,
    pub bucket: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(
    tag = "state",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum Remote {
    Ready {
        id: String,
        setting: RemoteSetting,
        has_secret: bool,
        warning: Vec<RemoteWarning>,
    },
    Broken {
        id: String,
        detail: String,
    },
}
impl Remote {
    pub fn id(&self) -> &str {
        match self {
            Self::Ready { id, .. } | Self::Broken { id, .. } => id,
        }
    }
    pub fn name(&self) -> &str {
        match self {
            Self::Ready { setting, .. } => &setting.name,
            Self::Broken { .. } => "Unreadable remote",
        }
    }
}

/// No `Debug`: a credential must not reach a log by accident.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Credential {
    pub access_key_id: String,
    pub secret_access_key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_token: Option<String>,
}
#[derive(Serialize)]
pub struct RemoteDraft {
    pub setting: RemoteSetting,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credential: Option<Credential>,
}
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteCheck {
    pub bucket_count: Option<u64>,
    pub region: Option<String>,
    pub warning: Vec<RemoteWarning>,
}
#[derive(Clone, Debug, Deserialize)]
pub struct Bucket {
    pub name: String,
    pub created: Option<Moment>,
}
#[derive(Clone, Debug, Deserialize)]
pub struct BucketCatalog {
    pub bucket: Vec<Bucket>,
}

// Objects

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Location {
    pub remote_id: String,
    pub bucket: String,
    pub prefix: String,
}
impl Location {
    /// `None` at a remote's root, which holds buckets and not objects.
    pub fn of(place: &Place) -> Option<Self> {
        Some(Self {
            remote_id: place.remote.clone(),
            bucket: place.bucket.clone()?,
            prefix: place.prefix.clone(),
        })
    }
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObjectRef {
    pub remote_id: String,
    pub bucket: String,
    pub key: String,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum Row {
    Folder {
        key: String,
        name: String,
        addressable: bool,
    },
    Object {
        key: String,
        name: String,
        addressable: bool,
        size: u64,
        modified: Moment,
        label: String,
    },
}
impl Row {
    pub fn name(&self) -> &str {
        match self {
            Self::Folder { name, .. } | Self::Object { name, .. } => name,
        }
    }
    pub fn is_folder(&self) -> bool {
        matches!(self, Self::Folder { .. })
    }
    pub fn addressable(&self) -> bool {
        match self {
            Self::Folder { addressable, .. } | Self::Object { addressable, .. } => *addressable,
        }
    }
    pub fn size(&self) -> u64 {
        match self {
            Self::Folder { .. } => 0,
            Self::Object { size, .. } => *size,
        }
    }
}
impl listing::Row for Row {
    fn key(&self) -> &str {
        match self {
            Self::Folder { key, .. } | Self::Object { key, .. } => key,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "_tag", rename_all_fields = "camelCase")]
pub enum Picked {
    Pick {
        key: Vec<String>,
    },
    Manifest {
        manifest_id: String,
        except: Vec<String>,
    },
}

#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "_tag", rename_all_fields = "camelCase")]
pub enum ObjectDetail {
    Object {
        r#ref: ObjectRef,
        name: String,
        size: u64,
        modified: Moment,
        etag: String,
        content_type: String,
        storage_class: Option<String>,
        metadata: BTreeMap<String, String>,
        race: bool,
    },
    Folder {
        r#ref: ObjectRef,
        name: String,
        marker: bool,
    },
}

// Listings

impl SortField {
    /// The direction a field starts with: newest and largest first.
    pub fn first(self) -> SortOrder {
        match self {
            Self::Name | Self::Kind => SortOrder::Ascending,
            Self::Size | Self::Modified => SortOrder::Descending,
        }
    }
}
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "_tag")]
pub enum ListingTarget {
    Folder {
        location: Location,
    },
    /// Every key of the bucket that begins with `start`, whichever folder it is in.
    Search {
        location: Location,
        start: String,
    },
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Arrangement {
    pub field: SortField,
    pub order: SortOrder,
    pub filter: String,
    pub group: GroupField,
}
/// Rows that follow each other under one header. The header has no offset.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct ListingGroup {
    pub label: String,
    pub count: usize,
}
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Listing {
    pub listing_id: String,
    pub revision: u64,
    pub arrangement: Arrangement,
    pub phase: ListingPhase,
    pub row_count: usize,
    pub loaded_count: u64,
    pub complete: bool,
    pub sorted: bool,
    /// May change under the same revision, at midnight.
    #[serde(default)]
    pub group: Vec<ListingGroup>,
    pub failure: Option<serde_json::Value>,
    /// When the rows were read, if they are a copy from an earlier look. They are shown, and prove nothing.
    #[serde(default)]
    pub seen: Option<Moment>,
}
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListingWindow {
    pub listing_id: String,
    pub revision: u64,
    pub offset: usize,
    pub row: Vec<Row>,
}
/// Where a row is in the revision that was asked about. A late answer names an old one.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListingPosition {
    pub listing_id: String,
    pub revision: u64,
    pub offset: Option<usize>,
}
/// Where many rows are, all in the revision that was asked about. A key that is not there may be let go of only when
/// the listing had finished: otherwise it is not there yet.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListingCheck {
    pub listing_id: String,
    pub revision: u64,
    /// One for each key, in the order they were asked in.
    pub offset: Vec<Option<usize>>,
    pub finished: bool,
}
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub manifest_id: String,
    pub listing_id: String,
    /// The revision that was frozen. A late answer names an old one and must be released.
    pub revision: u64,
    /// The rows that were really frozen, `end` exclusive. Fewer than asked for if the listing had fewer.
    pub start: usize,
    pub end: usize,
    pub count: u64,
    pub size: u64,
    pub more_exist: bool,
}

// Jobs

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobSource {
    pub remote_id: String,
    pub bucket: String,
    pub selection: Picked,
}
#[derive(Clone, Debug, Serialize)]
#[serde(tag = "_tag")]
pub enum JobRequest {
    Copy { source: JobSource, target: Location },
    Move { source: JobSource, target: Location },
    Rename { source: ObjectRef, name: String },
    Delete { source: JobSource },
}
#[derive(Clone, Debug, Serialize)]
#[serde(tag = "_tag")]
pub enum PathRequest {
    UploadPath {
        path: Vec<String>,
        target: Location,
    },
    DownloadPath {
        source: JobSource,
        directory: String,
    },
}
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobConflict {
    pub item: u64,
    pub name: String,
    pub source_size: u64,
    pub target_size: u64,
    pub target_modified: Moment,
}
// What a waiting job asks. The id is new whenever the question is, also about the same item.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobQuestion {
    pub question_id: String,
    #[serde(flatten)]
    pub conflict: JobConflict,
}
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobPlan {
    pub job_id: String,
    pub kind: JobKind,
    pub count: u64,
    pub size: u64,
    pub label: String,
    /// What the user chose and the plan holds. A folder is one, whatever is in it.
    pub root_count: u64,
    /// The first names of those.
    pub root: Vec<String>,
    pub conflict_count: u64,
    pub conflict: Vec<JobConflict>,
    pub notice: Vec<JobNotice>,
}
#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "_tag")]
pub enum PlanEvent {
    Counting { count: u64, size: u64 },
    Ready { plan: JobPlan },
}
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    pub job_id: String,
    pub kind: JobKind,
    pub state: JobState,
    pub phase: JobPhase,
    pub label: String,
    pub target: Option<String>,
    pub count: u64,
    pub done_count: u64,
    pub skipped_count: u64,
    pub failed_count: u64,
    pub kept_count: u64,
    pub size: u64,
    pub done_size: u64,
    pub current: Option<String>,
    pub conflict: Option<JobQuestion>,
    pub action: Vec<JobAction>,
    pub detail: Option<String>,
    pub created: Moment,
    pub updated: Moment,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Resolution {
    pub question_id: String,
    pub choice: ConflictChoice,
    pub every_item: bool,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Created {
    pub key: String,
    pub name: String,
}

/// What did not simply succeed. `item` is a sample, `total` counts them all.
#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct JobReport {
    pub total: u64,
    pub item: Vec<JobReportItem>,
}
#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct JobReportItem {
    pub name: String,
    pub detail: String,
}

// Desk

/// The contract's `Look`: how every folder is shown. Here that name belongs to Quick Look.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeskLook {
    pub view: ViewMode,
    pub field: SortField,
    pub order: SortOrder,
    pub group: GroupField,
    pub icon_size: IconSize,
    pub item_info: bool,
    pub detail: bool,
}
impl Default for DeskLook {
    fn default() -> Self {
        Self {
            view: ViewMode::List,
            field: SortField::Name,
            order: SortOrder::Ascending,
            group: GroupField::None,
            icon_size: IconSize::Medium,
            item_info: true,
            detail: true,
        }
    }
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "_tag", rename_all_fields = "camelCase")]
pub enum DeskPlace {
    Remote { remote_id: String },
    Folder { location: Location },
}
impl DeskPlace {
    pub fn of(place: &Place) -> Self {
        match Location::of(place) {
            Some(location) => Self::Folder { location },
            None => Self::Remote {
                remote_id: place.remote.clone(),
            },
        }
    }
    pub fn place(&self) -> Place {
        match self {
            Self::Remote { remote_id } => Place::remote(remote_id),
            Self::Folder { location } => {
                Place::bucket(&location.remote_id, &location.bucket).folder(&location.prefix)
            }
        }
    }
}
/// What the window brings back when it opens again.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Desk {
    pub place: Option<DeskPlace>,
    pub look: DeskLook,
}

// Preview

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    pub kind: PreviewKind,
    pub size: u64,
    pub preview_size: u64,
    /// The gallery may load it without being asked.
    #[serde(default)]
    pub automatic: bool,
    /// Names this description, to be sent back with a bounded fetch.
    pub version: String,
}
#[derive(Clone, Debug, Deserialize)]
pub struct PreviewFile {
    pub path: String,
    pub preview: Preview,
}

/// A reply whose content does not matter.
pub type Done = IgnoredAny;
