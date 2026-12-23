import { GroupText, OrderText, PickMenu, SortText, ViewText } from "@/client/config/menu.config"
import { GroupField, SortField, SortOrder } from "@/shared/config/listing.config"
import { ViewMode } from "@/shared/config/look.config"

import { HintOf } from "./action.usecase"
import { FinderMessage, type FinderModel } from "./state.usecase"

export interface PickItem {
  readonly value: string
  readonly label: string
  readonly checked: boolean
  readonly hint: string
}
/** Items in groups. Each group has at most one tick. */
export type Pick = ReadonlyArray<ReadonlyArray<PickItem>>

const among = <A extends string>(value: ReadonlyArray<A>, found: string): A | undefined =>
  value.find((one) => one === found)

const viewOrder = [ViewMode.ICON, ViewMode.LIST, ViewMode.COLUMN, ViewMode.GALLERY] as const
/** Finder's order, which is not the one of the columns. */
export const SortChoice = [SortField.NAME, SortField.KIND, SortField.MODIFIED, SortField.SIZE] as const
export const OrderChoice = [SortOrder.ASCENDING, SortOrder.DESCENDING] as const

/** What a menu offers, with a tick at what is chosen now. */
export const PickOf = ({ arrangement, mode }: FinderModel, menu: PickMenu): Pick => {
  const plain = (value: string, label: string, chosen: string) => ({
    value,
    label,
    checked: value === chosen,
    hint: ""
  })
  switch (menu) {
    case PickMenu.VIEW:
      return [
        viewOrder.map((value) => ({
          ...plain(value, ViewText[value].label, mode),
          hint: HintOf(ViewText[value].action)
        }))
      ]
    case PickMenu.GROUP:
      return [
        [plain(GroupField.NONE, GroupText[GroupField.NONE], arrangement.group)],
        SortChoice.map((value) => plain(value, GroupText[value], arrangement.group))
      ]
    case PickMenu.SORT:
      return [
        SortChoice.map((value) => plain(value, SortText[value], arrangement.field)),
        OrderChoice.map((value) => plain(value, OrderText[value], arrangement.order))
      ]
  }
}

/** What an item of a menu asks for. */
export const PickedFrom = (menu: PickMenu, value: string) => {
  switch (menu) {
    case PickMenu.VIEW: {
      const mode = among(viewOrder, value)
      return mode && FinderMessage.Acted({ action: ViewText[mode].action })
    }
    case PickMenu.GROUP: {
      const group = among(Object.values(GroupField), value)
      return group && FinderMessage.PickedGroup({ group })
    }
    case PickMenu.SORT: {
      const field = among(SortChoice, value)
      if (field) return FinderMessage.PickedSort({ field })
      const order = among(OrderChoice, value)
      return order && FinderMessage.PickedOrder({ order })
    }
  }
}
