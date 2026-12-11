import type { SelectOption, SelectRenderable } from "@opentui/core"

/**
 * Fills a list and returns its height in cells. A row that shows a description takes two cells,
 * and a select only draws rows that fit completely, so lists are sized in cells, not rows.
 */
export function fillSelect(list: SelectRenderable, options: SelectOption[], maxRows: number): number {
  const withDescription = options.some((option) => option.description)
  list.showDescription = withDescription
  list.options = options
  const rows = Math.max(1, Math.min(maxRows, options.length))
  list.height = rows * (withDescription ? 2 : 1)
  return list.height
}
