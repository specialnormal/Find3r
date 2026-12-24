import { SettingPlaceText, SettingText } from "@/shared/config/setting.config"
import { StartCode, StartText } from "@/shared/config/start.config"
import { ReleaseUrl } from "@/shared/config/update.config"

/** What Settings says, where a newer version is found, and what a helper that cannot start ends with. */
export const RecordSetting = () => ({
  text: SettingText,
  place: SettingPlaceText,
  release: ReleaseUrl.LATEST,
  start: { code: StartCode, text: StartText }
})
