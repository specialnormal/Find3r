import { HostName } from "@/shared/config/host.config"

/** The system this program runs on. */
export const HostBun: HostName = process.platform === "win32" ? HostName.WINDOWS : HostName.POSIX
