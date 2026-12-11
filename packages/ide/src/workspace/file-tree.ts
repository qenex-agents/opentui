import { readdirSync, statSync } from "node:fs"
import { join, relative, resolve, sep } from "node:path"

export interface FileTreeOptions {
  root: string
  /** Directory and file names left out of the tree. */
  ignore?: readonly string[]
  /** Largest number of entries read from one directory. */
  maxEntriesPerDirectory?: number
}

export interface FileNode {
  readonly path: string
  readonly name: string
  readonly isDirectory: boolean
  readonly depth: number
  readonly expanded: boolean
  /** True when the directory had more entries than `maxEntriesPerDirectory`. */
  readonly truncated: boolean
}

export const DEFAULT_IGNORED_NAMES: readonly string[] = [
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "dist",
  "build",
  "out",
  "target",
  ".next",
  ".turbo",
  ".cache",
  "coverage",
  ".venv",
  "__pycache__",
  ".DS_Store",
]

const DEFAULT_MAX_ENTRIES = 5000

interface Directory {
  entries: { name: string; isDirectory: boolean }[]
  truncated: boolean
}

/**
 * The workspace file tree. Directories are read when they are first expanded, so opening
 * a large workspace only reads its top level.
 */
export class FileTree {
  readonly root: string
  private readonly ignore: ReadonlySet<string>
  private readonly maxEntries: number
  private readonly expanded = new Set<string>()
  private readonly directories = new Map<string, Directory>()

  constructor(options: FileTreeOptions) {
    this.root = resolve(options.root)
    this.ignore = new Set(options.ignore ?? DEFAULT_IGNORED_NAMES)
    this.maxEntries = options.maxEntriesPerDirectory ?? DEFAULT_MAX_ENTRIES
    this.expanded.add(this.root)
  }

  /** The visible rows, parents before children, directories before files. */
  rows(): FileNode[] {
    const rows: FileNode[] = []
    this.collect(this.root, 0, rows)
    return rows
  }

  /** Every file path currently visible, which is what the file finder searches. */
  files(): string[] {
    return this.rows()
      .filter((row) => !row.isDirectory)
      .map((row) => row.path)
  }

  /**
   * Every file under the root, whether or not its directory is expanded, for the file
   * finder. Stops after `limit` files so a huge workspace cannot stall the UI.
   */
  allFiles(limit = 20_000): string[] {
    const files: string[] = []
    const walk = (directory: string): void => {
      if (files.length >= limit) return
      let names: string[]
      try {
        names = readdirSync(directory)
      } catch {
        return
      }
      for (const name of names) {
        if (files.length >= limit) return
        if (this.ignore.has(name)) continue
        const path = join(directory, name)
        let isDirectory: boolean
        try {
          isDirectory = statSync(path).isDirectory()
        } catch {
          continue
        }
        if (isDirectory) walk(path)
        else files.push(path)
      }
    }
    walk(this.root)
    return files
  }

  isExpanded(path: string): boolean {
    return this.expanded.has(resolve(path))
  }

  /** Expands a directory, reading it if needed. Returns false when it cannot be read. */
  expand(path: string): boolean {
    const target = resolve(path)
    if (!this.read(target)) return false
    this.expanded.add(target)
    return true
  }

  collapse(path: string): void {
    const target = resolve(path)
    this.expanded.delete(target)
    for (const expanded of [...this.expanded]) {
      if (expanded !== this.root && this.isInside(target, expanded)) this.expanded.delete(expanded)
    }
  }

  toggle(path: string): boolean {
    const target = resolve(path)
    if (this.expanded.has(target)) {
      this.collapse(target)
      return false
    }
    return this.expand(target)
  }

  /** Reads every expanded directory again, keeping which ones are expanded. */
  refresh(): void {
    this.directories.clear()
    for (const path of [...this.expanded]) this.read(path)
  }

  /** The path relative to the root, with forward slashes. */
  relative(path: string): string {
    return relative(this.root, resolve(path)).split(sep).join("/")
  }

  private collect(directory: string, depth: number, rows: FileNode[]): void {
    const listing = this.directories.get(directory) ?? this.read(directory)
    if (!listing) return
    for (const entry of listing.entries) {
      const path = join(directory, entry.name)
      const expanded = entry.isDirectory && this.expanded.has(path)
      rows.push({
        path,
        name: entry.name,
        isDirectory: entry.isDirectory,
        depth,
        expanded,
        truncated: listing.truncated,
      })
      if (expanded) this.collect(path, depth + 1, rows)
    }
  }

  private read(directory: string): Directory | null {
    let names: string[]
    try {
      names = readdirSync(directory)
    } catch {
      return null
    }
    const entries: { name: string; isDirectory: boolean }[] = []
    let truncated = false
    for (const name of names) {
      if (this.ignore.has(name)) continue
      if (entries.length >= this.maxEntries) {
        truncated = true
        break
      }
      let isDirectory: boolean
      try {
        isDirectory = statSync(join(directory, name)).isDirectory()
      } catch {
        continue
      }
      entries.push({ name, isDirectory })
    }
    entries.sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base" })
    })
    const listing = { entries, truncated }
    this.directories.set(directory, listing)
    return listing
  }

  private isInside(parent: string, path: string): boolean {
    const from = relative(parent, path)
    return from !== "" && !from.startsWith("..") && !from.startsWith(sep)
  }
}
