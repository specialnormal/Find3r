import { BunRuntime } from "@effect/platform-bun"
import { Console, Data, Effect } from "effect"

import { EncodeKey } from "@/shared/dto/key.dto"

import { MakeOrigin } from "./origin.bun"
import { Pattern } from "./sample.bun"

/**
 * Both halves of `deploy/drive.sh`. `seed` fills the test servers and prints the script the Mac app plays; `verify`
 * looks at the servers afterwards.
 */

class DriveError extends Data.TaggedError("DriveError")<{ readonly message: string }> {}

const garage = {
  endpoint: "http://127.0.0.1:3900",
  region: "garage",
  accessKeyId: "GKf1ad3ef1ad3ef1ad3ef1ad3e",
  secretAccessKey: "f1ad3e00".repeat(8)
}
const versity = {
  endpoint: "http://127.0.0.1:7070",
  region: "us-east-1",
  accessKeyId: "find3r-local-test",
  secretAccessKey: "find3r-local-test-secret"
}
const [from, to] = [MakeOrigin(garage), MakeOrigin(versity)]

const small = Array.from({ length: 40 }, (_, index) => ({
  key: `album/รูปที่ ${String(index + 1).padStart(2, "0")}.txt`,
  body: new Uint8Array(new TextEncoder().encode(`รูป ${index}\n`))
}))
const large = ["video-a.bin", "video-b.bin", "video-c.bin"].map((name, index) => ({
  key: `album/${name}`,
  body: Pattern(64 * 1024 * 1024, index + 11)
}))
const file = [...small, ...large]

const [mode, run = "", out = "", option] = Bun.argv.slice(2)
const line = (...word: ReadonlyArray<string>) => word.join("\t")

const Seed = Effect.gen(function* () {
  yield* Effect.forEach(file, ({ body, key }) => from.put("archive", EncodeKey(`${run}/${key}`), body), {
    concurrency: 8,
    discard: true
  })
  // Destinations must exist to be opened.
  yield* Effect.forEach(["copied", "moved"], (name) => to.put("archive", `${run}/${name}/`, ""), { discard: true })
  const remote = (
    provider: string,
    name: string,
    { accessKeyId, endpoint, region, secretAccessKey }: typeof garage
  ) => [
    line("remote", provider, name, endpoint, region, accessKeyId, secretAccessKey),
    line("shot", `${out}/form-${name}.png`),
    line("save", name)
  ]
  const transfer = (folder: string, key: string, kind: string) => [
    line("go", "Garage", "archive", `${run}/`, "1"),
    line("key", "home"),
    line("chosen", "album"),
    line("key", "cmd-c"),
    line("go", "Versity", "archive", `${run}/${folder}/`, "0"),
    line("key", key),
    line("asked"),
    line("shot", `${out}/${kind}-question.png`),
    line("confirm", `${out}/${kind}`),
    line("rows", "1")
  ]
  yield* Console.log(
    [
      line("ready"),
      line("status"),
      line("wait", "300"),
      line("shot", `${out}/welcome.png`),
      // The form stays open with what was typed, and the next one replaces it.
      ...remote("Garage", "Mistyped", { ...garage, secretAccessKey: "0".repeat(64) }).slice(0, 1),
      line("refused"),
      line("shot", `${out}/refused.png`),
      ...remote("Garage", "Garage", garage),
      ...remote("Other S3", "Versity", versity),
      line("go", "Garage", "archive", `${run}/album/`, String(file.length)),
      line("wait", "300"),
      line("shot", `${out}/listing.png`),
      ...transfer("copied", "cmd-v", "copy"),
      ...transfer("moved", "cmd-alt-v", "move"),
      line("shot", `${out}/after.png`),
      ...(option === "no-offer" ? [] : [line("offered"), line("shot", `${out}/offer.png`), line("choose", "false")]),
      line("setting"),
      line("shot", `${out}/setting.png`),
      line("check"),
      line("clear"),
      line("shot", `${out}/setting-after.png`),
      line("key", "escape")
    ].join("\n")
  )
})

const Verify = Effect.gen(function* () {
  yield* Effect.forEach(
    ["copied", "moved"].flatMap((folder) => file.map((one) => ({ ...one, folder }))),
    ({ body, folder, key }) =>
      Effect.filterOrFail(
        to.get("archive", EncodeKey(`${run}/${folder}/${key}`)),
        (got) => Buffer.compare(got.body, body) === 0,
        () => new DriveError({ message: `${folder}/${key} differs` })
      ),
    { concurrency: 6, discard: true }
  )
  const left = yield* from.list("archive", `${run}/`)
  if (left.length > 0) return yield* new DriveError({ message: `The move left ${left.length} sources` })
  yield* Console.log(`${file.length} objects copied and moved byte for byte. No source is left.`)
})

/** For a window whose helper cannot start. */
const Dead = Console.log([line("dead"), line("wait", "300"), line("shot", `${run}/dead-key.png`)].join("\n"))

BunRuntime.runMain(mode === "seed" ? Seed : mode === "dead" ? Dead : Verify)
