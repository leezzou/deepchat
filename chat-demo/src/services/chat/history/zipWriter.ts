import { collectBackup, type BackupFiles } from '../../backup/backupFiles.js'
import { Zip, ZipPassThrough } from 'fflate'

// ZIP32 字段中的哨兵值表示需要 ZIP64；当前格式不支持 ZIP64。
const ZIP64_SIZE = 0xffffffff
const ZIP64_COUNT = 0xffff

export class ArchiveLimitError extends Error {
  constructor() {
    super('History archive requires unsupported ZIP64 fields')
    this.name = 'ArchiveLimitError'
  }
}

const invalid = (): never => {
  throw new Error('Invalid history archive entry')
}

/** 与读取端保持相同路径规则，成品必须能再次导入。 */
const entryName = (name: string) => {
  const normalized = name.normalize('NFC')
  if (
    !normalized ||
    normalized.includes('\\') ||
    normalized.includes('\0') ||
    /^[A-Za-z]:/.test(normalized) ||
    normalized.split('/').some((part) => !part || part === '.' || part === '..')
  ) {
    invalid()
  }
  const bytes = new TextEncoder().encode(normalized)
  if (bytes.length > 0xffff) {
    throw new ArchiveLimitError()
  }
  // 拒绝孤立代理项，避免编码时替换成 U+FFFD 后改变附件的关联路径。
  if (new TextDecoder().decode(bytes) !== normalized) {
    invalid()
  }
  return { name: normalized, byteLength: bytes.length }
}

type Entry = { name: string; blob: Blob }
type Entries = Iterable<Entry> | AsyncIterable<Entry>

/** STORE streams each session before loading the next. Only ZIP headers and
 * the current input chunk remain live until the central directory is emitted. */
async function* archiveBytes(entries: Entries) {
  const names = new Set<string>()
  let dataSize = 0
  let directorySize = 0
  let size = 0
  let completed = false
  const pending: Uint8Array[] = []
  const zip = new Zip((error, chunk, final) => {
    if (error) {
      throw error
    }
    size += chunk.byteLength
    if (size > dataSize + directorySize + 22) {
      invalid()
    }
    pending.push(chunk)
    completed = final
  })
  try {
    for await (const { name, blob } of entries) {
      const normalized = entryName(name)
      if (names.has(normalized.name)) {
        invalid()
      }
      names.add(normalized.name)
      dataSize += blob.size + 46 + normalized.byteLength
      directorySize += 46 + normalized.byteLength
      if (names.size >= ZIP64_COUNT || dataSize >= ZIP64_SIZE || directorySize >= ZIP64_SIZE) {
        throw new ArchiveLimitError()
      }
      const entry = new ZipPassThrough(normalized.name)
      entry.mtime = new Date(1980, 0, 1)
      zip.add(entry)
      const reader = blob.stream().getReader()
      let written = 0
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) {
            break
          }
          written += value.byteLength
          if (written > blob.size) {
            invalid()
          }
          entry.push(value)
          yield* pending.splice(0)
        }
        if (written !== blob.size) {
          invalid()
        }
        entry.push(new Uint8Array(), true)
        yield* pending.splice(0)
      } finally {
        await reader.cancel().catch(() => {})
        reader.releaseLock()
      }
    }
    zip.end()
    if (!completed || size !== dataSize + directorySize + 22) {
      invalid()
    }
    yield* pending
  } finally {
    zip.terminate()
  }
}

export async function writeArchive(entries: Entries, files?: BackupFiles) {
  const blob = await collectBackup(archiveBytes(entries), files)
  return blob.slice(0, blob.size, 'application/zip')
}
