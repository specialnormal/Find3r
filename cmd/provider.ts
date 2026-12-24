import { ConnectAdvice, Provider, ProviderPreset, RemoteText } from "@/shared/config/remote.config"

const account = "0123456789abcdef0123456789abcdef"
const cloud = `https://${account}.r2.cloudflarestorage.com`

/** `from` as it was typed over an empty form, and what of it has to change. */
const vector = (
  name: string,
  provider: Provider,
  typed: Readonly<Partial<Record<"bucket" | "endpoint" | "name" | "region", string>>>,
  to: Readonly<Partial<Record<"bucket" | "endpoint" | "name" | "region", string>>>,
  saved: string | null = null
) => ({
  name,
  from: { provider, name: "Mine", endpoint: "", region: ProviderPreset[provider].region, bucket: "", ...typed },
  saved,
  to
})

/** What both apps say and know about each provider, and how they read what is pasted. */
export const RecordProvider = () => ({
  preset: Object.values(Provider).map((provider) => ({ provider, ...ProviderPreset[provider] })),
  text: RemoteText,
  advice: ConnectAdvice,
  vector: [
    vector("a whole address stays", Provider.CUSTOM, { endpoint: "http://nas:9000" }, {}),
    vector("a bare host", Provider.MINIO, { endpoint: " nas.local:9000/ " }, { endpoint: "https://nas.local:9000" }),
    vector("nothing", Provider.GARAGE, { endpoint: "  " }, { endpoint: "" }),
    vector("no name", Provider.GARAGE, { endpoint: "http://nas:3900", name: " " }, { name: "Garage" }),
    vector(
      "no name for another server",
      Provider.CUSTOM,
      { endpoint: "s3.example.com", name: "" },
      {
        endpoint: "https://s3.example.com",
        name: "s3.example.com"
      }
    ),
    vector("no name and no address", Provider.CUSTOM, { name: "" }, { name: "Other S3" }),
    vector(
      "white space",
      Provider.AWS,
      { endpoint: "https://s3.eu-west-1.amazonaws.com", region: " eu-west-1 ", name: " Work " },
      {
        region: "eu-west-1",
        name: "Work"
      }
    ),
    vector("a Cloudflare account", Provider.CLOUDFLARE_R2, { endpoint: account }, { endpoint: cloud }),
    vector(
      "a Cloudflare bucket",
      Provider.CLOUDFLARE_R2,
      { endpoint: `${cloud}/photo` },
      { endpoint: cloud, bucket: "photo" }
    ),
    vector(
      "a Cloudflare bucket beside others",
      Provider.CLOUDFLARE_R2,
      { endpoint: `${cloud}/photo`, bucket: "video " },
      {
        endpoint: cloud,
        bucket: "video, photo"
      }
    ),
    vector(
      "a Cloudflare bucket named already",
      Provider.CLOUDFLARE_R2,
      { endpoint: `${cloud}/photo/`, bucket: "photo" },
      {
        endpoint: cloud
      }
    ),
    vector(
      "a Cloudflare jurisdiction",
      Provider.CLOUDFLARE_R2,
      { endpoint: `https://${account}.eu.r2.cloudflarestorage.com/photo` },
      { endpoint: `https://${account}.eu.r2.cloudflarestorage.com`, bucket: "photo" }
    ),
    vector("a longer Cloudflare path", Provider.CLOUDFLARE_R2, { endpoint: `${cloud}/photo/2026` }, {}),
    vector(
      "the region of Backblaze",
      Provider.BACKBLAZE_B2,
      { endpoint: "s3.eu-central-003.backblazeb2.com" },
      {
        endpoint: "https://s3.eu-central-003.backblazeb2.com",
        region: "eu-central-003"
      }
    ),
    vector(
      "a saved address keeps its region",
      Provider.BACKBLAZE_B2,
      { endpoint: "https://s3.eu-central-003.backblazeb2.com" },
      {},
      "https://s3.eu-central-003.backblazeb2.com"
    )
  ]
})
