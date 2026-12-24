import { AppConfig } from "@/shared/config/app.config"
import { HostName } from "@/shared/config/host.config"
import { IsRooted, JoinPath } from "@/shared/dto/path.dto"

/** The folder for settings in the user's own one, the same on every system. */
export const SettingFolder = ".config"

/** Where the desktop app keeps its data unless it is told otherwise. */
export const DataDirectoryOf = (home: string): string =>
  JoinPath(home, `${SettingFolder}/${AppConfig.NAME.toLowerCase()}`)

/** Where versions before 0.4 kept it. `local` is what Windows says in `LOCALAPPDATA`. */
export const FormerDirectoryOf = (host: HostName, home: string, local: string | undefined): string => {
  if (host === HostName.POSIX) return JoinPath(home, `Library/Application Support/${AppConfig.NAME}`)
  const folder = local !== undefined && IsRooted(local, host) ? local : JoinPath(home, "AppData/Local")
  return JoinPath(folder, AppConfig.NAME)
}
