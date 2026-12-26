import { spawnSync } from "node:child_process"

import { expect, it } from "@effect/vitest"
import { Effect } from "effect"

const invoke = (mode: string, env: Readonly<Record<string, string>>) =>
  Effect.sync(() => spawnSync("bash", ["deploy/notarize.sh", mode], { encoding: "utf8", env, timeout: 10_000 }))

it.effect("refuses to sign a release without the Apple identity, even on a release branch", () =>
  Effect.gen(function* () {
    for (const branch of ["main", "edge"]) {
      const run = yield* invoke("sign", { GITHUB_REF: `refs/heads/${branch}`, APPLE_TEAM_ID: "TESTTEAM11" })
      expect(run.status).toBe(1)
      expect(run.stderr).toContain("APPLE_CERTIFICATE")
    }
  })
)

// Only stand in for the Apple commands. An exit code alone does not say whether Apple accepted the app.
const submit = (status: string, code: number) =>
  Effect.sync(() =>
    spawnSync(
      "bash",
      [
        "-c",
        `
          xcrun() {
            case "$1 $2" in
              "notarytool submit") echo "$STATUS"; return "$CODE" ;;
              "stapler staple") echo "stapled $3" ;;
              *) return 2 ;;
            esac
          }
          plutil() { [[ $1 == -extract && $2 == status ]] && cat; }
          source deploy/staple-mac.sh Find3r.app submission.zip
        `
      ],
      {
        encoding: "utf8",
        env: {
          STATUS: status,
          CODE: String(code),
          APPLE_ID: "test",
          APPLE_APP_PASSWORD: "test",
          APPLE_TEAM_ID: "TESTTEAM11"
        }
      }
    )
  )

it.effect("stops before stapling on rejection, a pending submission, a missing answer or a failed request", () =>
  Effect.gen(function* () {
    for (const status of ["Invalid", "In Progress", "", "Accepted"]) {
      const result = yield* submit(status, status === "Accepted" ? 1 : 0)
      expect(result.status).not.toBe(0)
      expect(result.stdout).not.toContain("stapled")
    }
    const accepted = yield* submit("Accepted", 0)
    expect(accepted.status).toBe(0)
    expect(accepted.stdout).toContain("stapled Find3r.app")
  })
)
