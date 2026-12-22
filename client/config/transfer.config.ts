import { AppConfig } from "@/shared/config/app.config"

export const SocketConfig = {
  PING: "10 seconds",
  PING_TIMEOUT: "10 seconds",
  RETRY_FIRST: "500 millis",
  RETRY_LAST: "5 seconds"
} as const

export const UploadConfig = {
  /** Files sent at once. The rest wait in the list. */
  FILE: 3,
  /** Parts of one file sent at once. */
  PART: 3,
  /** Tries again after a lost connection. Sending a part twice is harmless. */
  RETRY: 6,
  RETRY_FIRST: "500 millis",
  FALLBACK_TYPE: "application/octet-stream"
} as const

export const ProductName = AppConfig.NAME
