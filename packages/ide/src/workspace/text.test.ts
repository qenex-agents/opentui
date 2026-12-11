import { describe, expect, test } from "bun:test"

import {
  applyTextEdits,
  comparePositions,
  endPosition,
  getTextRange,
  lineCount,
  lineStartOffsets,
  offsetToPosition,
  positionToOffset,
  wordRangeBefore,
  type Utf16TextEdit,
} from "./text.js"

const TEXT = "const a = 1\nconst b = 2\n\nconst 日本 = '✓'\n"

describe("lineStartOffsets", () => {
  test("lists the start of every line and the end of the text", () => {
    expect(lineStartOffsets(TEXT)).toEqual([0, 12, 24, 25, 40])
    expect(lineStartOffsets("")).toEqual([0])
    expect(lineCount(TEXT)).toBe(5)
  })
})

describe("offsetToPosition", () => {
  test("maps offsets to line and UTF-16 character", () => {
    expect(offsetToPosition(TEXT, 0)).toEqual({ line: 0, character: 0 })
    expect(offsetToPosition(TEXT, 11)).toEqual({ line: 0, character: 11 })
    expect(offsetToPosition(TEXT, 12)).toEqual({ line: 1, character: 0 })
    expect(offsetToPosition(TEXT, 24)).toEqual({ line: 2, character: 0 })
    expect(offsetToPosition(TEXT, 25)).toEqual({ line: 3, character: 0 })
    // The line ends with '✓', which is one UTF-16 unit after two CJK characters.
    expect(offsetToPosition(TEXT, 39)).toEqual({ line: 3, character: 14 })
  })

  test("counts a surrogate pair as two characters", () => {
    const text = "a😀b"
    expect(offsetToPosition(text, 1)).toEqual({ line: 0, character: 1 })
    expect(offsetToPosition(text, 3)).toEqual({ line: 0, character: 3 })
    expect(offsetToPosition(text, 4)).toEqual({ line: 0, character: 4 })
  })

  test("clamps offsets outside the text", () => {
    expect(offsetToPosition(TEXT, -5)).toEqual({ line: 0, character: 0 })
    expect(offsetToPosition(TEXT, 1000)).toEqual(endPosition(TEXT))
    expect(offsetToPosition(TEXT, Number.NaN)).toEqual({ line: 0, character: 0 })
  })

  test("treats the offset after a trailing newline as a new empty line", () => {
    expect(offsetToPosition("a\n", 2)).toEqual({ line: 1, character: 0 })
  })
})

describe("positionToOffset", () => {
  test("is the inverse of offsetToPosition", () => {
    for (let offset = 0; offset <= TEXT.length; offset++) {
      expect(positionToOffset(TEXT, offsetToPosition(TEXT, offset))).toBe(offset)
    }
  })

  test("clamps lines and characters outside the text", () => {
    expect(positionToOffset(TEXT, { line: 99, character: 99 })).toBe(TEXT.length)
    expect(positionToOffset(TEXT, { line: -1, character: -1 })).toBe(0)
    expect(positionToOffset(TEXT, { line: 0, character: 500 })).toBe(11)
  })

  test("does not cross a line break", () => {
    expect(positionToOffset(TEXT, { line: 0, character: 12 })).toBe(11)
  })
})

describe("ranges", () => {
  test("compare and read ranges", () => {
    expect(comparePositions({ line: 1, character: 0 }, { line: 1, character: 2 })).toBeLessThan(0)
    expect(comparePositions({ line: 2, character: 0 }, { line: 1, character: 9 })).toBeGreaterThan(0)
    expect(comparePositions({ line: 1, character: 1 }, { line: 1, character: 1 })).toBe(0)
    expect(getTextRange(TEXT, { start: { line: 0, character: 6 }, end: { line: 0, character: 7 } })).toBe("a")
    expect(getTextRange(TEXT, { start: { line: 1, character: 6 }, end: { line: 3, character: 5 } })).toBe(
      "b = 2\n\nconst",
    )
  })

  test("wordRangeBefore covers the identifier that ends at the offset", () => {
    const text = "const value = obj.property"
    expect(wordRangeBefore(text, 25)).toEqual({
      start: { line: 0, character: 18 },
      end: { line: 0, character: 25 },
    })
    expect(wordRangeBefore(text, 5)).toEqual({ start: { line: 0, character: 0 }, end: { line: 0, character: 5 } })
    expect(wordRangeBefore(text, 6)).toEqual({ start: { line: 0, character: 6 }, end: { line: 0, character: 6 } })
  })
})

describe("applyTextEdits", () => {
  test("applies one edit", () => {
    const edits: Utf16TextEdit[] = [
      { range: { start: { line: 0, character: 6 }, end: { line: 0, character: 7 } }, newText: "x" },
    ]
    expect(applyTextEdits(TEXT, edits)).toBe("const x = 1\nconst b = 2\n\nconst 日本 = '✓'\n")
  })

  test("applies several edits given out of order, including insertions and deletions", () => {
    const edits: Utf16TextEdit[] = [
      { range: { start: { line: 3, character: 6 }, end: { line: 3, character: 8 } }, newText: "world" },
      { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "// header\n" },
      { range: { start: { line: 1, character: 0 }, end: { line: 2, character: 0 } }, newText: "" },
    ]
    expect(applyTextEdits(TEXT, edits)).toBe("// header\nconst a = 1\n\nconst world = '✓'\n")
  })

  test("keeps UTF-16 offsets valid when an earlier edit changes the length", () => {
    const text = "😀😀"
    const edits: Utf16TextEdit[] = [
      { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "a" },
      { range: { start: { line: 0, character: 2 }, end: { line: 0, character: 4 } }, newText: "b" },
    ]
    expect(applyTextEdits(text, edits)).toBe("ab")
  })

  test("returns the text unchanged for no edits", () => {
    expect(applyTextEdits(TEXT, [])).toBe(TEXT)
  })

  test("rejects overlapping edits without returning a partial result", () => {
    const edits: Utf16TextEdit[] = [
      { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: "a" },
      { range: { start: { line: 0, character: 4 }, end: { line: 0, character: 8 } }, newText: "b" },
    ]
    expect(() => applyTextEdits(TEXT, edits)).toThrow(RangeError)
  })

  test("accepts edits that touch at a boundary", () => {
    const edits: Utf16TextEdit[] = [
      { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: "a" },
      { range: { start: { line: 0, character: 5 }, end: { line: 0, character: 8 } }, newText: "b" },
    ]
    // "const" and " a " are replaced; the space before "=" is part of the second edit.
    expect(applyTextEdits(TEXT, edits)).toBe("ab= 1\nconst b = 2\n\nconst 日本 = '✓'\n")
  })

  test("rejects an inverted range", () => {
    const edits: Utf16TextEdit[] = [
      { range: { start: { line: 1, character: 2 }, end: { line: 0, character: 2 } }, newText: "x" },
    ]
    expect(() => applyTextEdits(TEXT, edits)).toThrow(RangeError)
  })
})
