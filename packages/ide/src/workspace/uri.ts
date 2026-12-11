import { isAbsolute, resolve } from "node:path"

/**
 * `file://` URI conversion for the Windows, macOS and Linux path forms.
 *
 * The drive letter keeps its colon and every other reserved character is percent-encoded
 * once, so `uriToPath(pathToUri(p))` is `canonicalPath(p)` for any absolute path on the
 * host platform.
 */

const IS_WINDOWS = process.platform === "win32"

function encodeSegment(segment: string): string {
  return encodeURIComponent(segment).replace(/%2F/gi, "%2F")
}

function normalizeSeparators(path: string): string {
  return IS_WINDOWS ? path.replaceAll("/", "\\") : path
}

/**
 * The one spelling of a path on this platform: on Windows the drive letter is upper-case.
 * A server answers with its own spelling of a file's URI, so paths and URIs are compared
 * after this normalization.
 */
export function canonicalPath(path: string): string {
  return IS_WINDOWS ? path.replace(/^([a-z]):(?=[\\/])/, (_match, letter: string) => `${letter.toUpperCase()}:`) : path
}

/** Converts an absolute or relative path to a `file://` URI. */
export function pathToUri(path: string): string {
  const absolute = canonicalPath(normalizeSeparators(resolve(path)))

  if (IS_WINDOWS) {
    if (absolute.startsWith("\\\\")) {
      // UNC: \\server\share\dir -> file://server/share/dir
      const [server, ...rest] = absolute.slice(2).split("\\")
      return `file://${encodeSegment(server ?? "")}/${rest.map(encodeSegment).join("/")}`
    }
    const match = /^([A-Za-z]:)\\(.*)$/.exec(absolute)
    if (match) {
      const tail = match[2] ? `/${match[2].split("\\").map(encodeSegment).join("/")}` : ""
      return `file:///${match[1]}${tail}`
    }
  }

  return `file://${absolute.split("/").map(encodeSegment).join("/")}`
}

/** Converts a `file://` URI to a path on the host platform. Throws for any other scheme. */
export function uriToPath(uri: string): string {
  let url: URL
  try {
    url = new URL(uri)
  } catch {
    throw new Error(`Not a URI: ${uri}`)
  }
  if (url.protocol !== "file:") throw new Error(`Not a file URI: ${uri}`)

  const decoded = decodeURIComponent(url.pathname)
  if (!IS_WINDOWS) return decoded

  if (url.hostname) {
    return `\\\\${url.hostname}${decoded.replaceAll("/", "\\")}`
  }
  const drive = /^\/([A-Za-z]:)(\/.*)?$/.exec(decoded)
  if (drive) return canonicalPath(`${drive[1]}${(drive[2] ?? "").replaceAll("/", "\\")}`)
  return decoded.replaceAll("/", "\\")
}

/**
 * The one spelling of a URI: every `file://` URI is converted to a path and back.
 *
 * A server may spell a file URI differently from the client. vscode-languageserver, for
 * one, answers `file:///c%3A/project/main.ts` for a document the client opened as
 * `file:///C:/project/main.ts`. Any other scheme, and a URI that cannot be parsed, is
 * returned as it is.
 */
export function normalizeUri(uri: string): string {
  if (!/^file:/i.test(uri)) return uri
  try {
    return pathToUri(uriToPath(uri))
  } catch {
    return uri
  }
}

export function isAbsolutePath(path: string): boolean {
  return isAbsolute(path) || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\")
}
