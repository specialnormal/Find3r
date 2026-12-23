import { AppConfig } from "@/shared/config/app.config"
import { HostName } from "@/shared/config/host.config"
import { IsRooted, JoinPath } from "@/shared/dto/path.dto"

/**
 * Where the desktop app keeps its data unless it is told otherwise. `local` is what Windows says in `LOCALAPPDATA`.
 * That folder stays on this computer, as the key in the Credential Manager does.
 */
export const DataDirectoryOf = (host: HostName, home: string, local: string | undefined): string => {
  if (host === HostName.POSIX) return JoinPath(home, `Library/Application Support/${AppConfig.NAME}`)
  const folder = local !== undefined && IsRooted(local, host) ? local : JoinPath(home, "AppData/Local")
  return JoinPath(folder, AppConfig.NAME)
}
