import { Config, Effect, Option, Schema } from "effect"

import { AppConfig, EnvName } from "@/shared/config/app.config"

const Port = Schema.FiniteFromString.pipe(
  Schema.decodeTo(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })))
)
const Origin = Schema.String.check(
  Schema.makeFilter(
    (text: string) =>
      (URL.canParse(text) && new URL(text).origin === text) || "must be an origin such as https://a.test"
  )
)

/** Every environment entry, decoded once by an entrypoint. Values that hold secrets stay redacted. */
const EnvEntries = Config.all({
  host: Config.String(EnvName.HOST).pipe(Config.withDefault(AppConfig.HOST)),
  port: Config.schema(Port, EnvName.PORT).pipe(Config.withDefault(AppConfig.PORT)),
  /** The public origin. It sets the Origin check and, for https, the Secure cookie. */
  origin: Config.schema(Origin, EnvName.ORIGIN).pipe(Config.option),
  /** Required by the web server. The desktop helper has its own default, see `data.config.ts`. */
  dataDirectory: Config.String(EnvName.DATA_DIR).pipe(Config.option),
  localData: Config.String(EnvName.LOCAL_DATA).pipe(Config.option),
  password: Config.Redacted(EnvName.PASSWORD).pipe(Config.option),
  passwordFile: Config.String(EnvName.PASSWORD_FILE).pipe(Config.option),
  masterKey: Config.Redacted(EnvName.MASTER_KEY).pipe(Config.option),
  masterKeyFile: Config.String(EnvName.MASTER_KEY_FILE).pipe(Config.option),
  keychain: Config.Boolean(EnvName.KEYCHAIN).pipe(Config.withDefault(true)),
  updateCheck: Config.Boolean(EnvName.UPDATE_CHECK).pipe(Config.withDefault(true)),
  report: Config.Boolean(EnvName.REPORT).pipe(Config.withDefault(true)),
  /** The window that an update has just opened says no, for the old helper may have to follow at once. */
  linger: Config.Boolean(EnvName.LINGER).pipe(Config.withDefault(true)),
  /** The zone of this machine unless `TZ` names one. The Docker image sets `TZ`, since a container has no zone. */
  timeZone: Config.String(EnvName.TIME_ZONE).pipe(Config.option)
})

/**
 * The machine's zone is only asked for when `TZ` is absent. Asking earlier loads the time zone data on every start,
 * even when the image or service names a zone.
 */
export const EnvConfig = Config.mapEffect(EnvEntries, (env) =>
  Effect.sync(() => ({
    ...env,
    timeZone: Option.getOrElse(env.timeZone, () => new Intl.DateTimeFormat().resolvedOptions().timeZone)
  }))
)
export type EnvConfig = Config.Success<typeof EnvConfig>
