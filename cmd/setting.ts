import { Platform } from "@/shared/config/feature.config"
import { ReportNoticeNow } from "@/shared/config/report.config"
import { SettingPlaceText, SettingText } from "@/shared/config/setting.config"
import { StartCode, StartText } from "@/shared/config/start.config"
import { SupportSale, SupportText, SupportUrl, type Sale } from "@/shared/config/support.config"
import { ReleaseUrl } from "@/shared/config/update.config"

/**
 * What Settings says, where a newer version, help and the page to buy are found, and what a helper that cannot start
 * ends with.
 */
export const RecordSetting = (sale: Sale = SupportSale) => ({
  text: SettingText,
  place: SettingPlaceText,
  /** What the notice among these words names. */
  notice: ReportNoticeNow,
  release: ReleaseUrl.LATEST,
  support: {
    text: SupportText,
    help: SupportUrl.HELP,
    buy: {
      [Platform.MAC]: sale[Platform.MAC] ? SupportUrl.BUY : null,
      [Platform.WINDOWS]: sale[Platform.WINDOWS] ? SupportUrl.BUY : null
    }
  },
  start: { code: StartCode, text: StartText }
})
