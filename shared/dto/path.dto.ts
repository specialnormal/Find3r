import { Schema } from "effect"

import { HostName } from "@/shared/config/host.config"

const rooted = {
  [HostName.POSIX]: /^\/[^\0]*$/,
  // A drive or a share. `\\.\` and `\\?\` name devices and skip every check of a name, and `C:a` depends on where the
  // program stands. A later colon would name a hidden stream of a file.
  [HostName.WINDOWS]: /^(?:[A-Za-z]:\\|\\\\(?![.?](?:[\\/]|$))[^\\/:\0]+\\[^\\/:\0]+(?:\\|$))[^:\0]*$/
} as const satisfies Record<HostName, RegExp>

/** Whether this is an absolute path as that host writes it. */
export const IsRooted = (path: string, host: HostName): boolean => rooted[host].test(path)

/** An absolute path of either host. The disk refuses one that is not its own. */
export const LocalPath = Schema.String.check(
  Schema.makeFilter(
    (path: string) => Object.values(HostName).some((host) => IsRooted(path, host)) || "must be absolute"
  ),
  Schema.isMaxLength(4_096)
)

// An absolute path tells by its start whose it is, so none of the following has to be told.
const separatorOf = (path: string) => (/^(?:[A-Za-z]:|\\\\)/.test(path) ? "\\" : "/")
const isWindows = (path: string) => separatorOf(path) === "\\"
const closed = (folder: string) => (folder.endsWith(separatorOf(folder)) ? folder : `${folder}${separatorOf(folder)}`)

/** With `/` for every separator, to compare or to cut. On POSIX a backslash is a letter like any other. */
export const SlashPath = (path: string): string => (isWindows(path) ? path.replaceAll("\\", "/") : path)

/** The path of a name with `/` separators below a folder. */
export const JoinPath = (directory: string, name: string): string =>
  `${closed(directory)}${isWindows(directory) ? name.replaceAll("/", "\\") : name}`

/** The folder that `name` is below, so that `JoinPath` gives `path` again. */
export const BasePath = (path: string, name: string): string => {
  const base = path.slice(0, path.length - name.length - 1)
  // Without its separator a root is another place: the empty path, or where the program stands on that drive.
  return base === "" || /^[A-Za-z]:$/.test(base) ? closed(base) : base
}

/** The name of `path` below a folder that holds it, with `/` separators. Empty for the folder itself if it is a root. */
export const NameBelow = (directory: string, path: string): string => SlashPath(path).slice(closed(directory).length)

/** Whether `path` is this folder or in it. Both must be real paths, or a link could lead out. */
export const IsBelow = (path: string, folder: string): boolean => path === folder || path.startsWith(closed(folder))
