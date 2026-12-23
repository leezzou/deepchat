import type { Directory, FilesystemPlugin } from '@capacitor/filesystem'

export class CacheWriteError extends Error {
  constructor() {
    super('Could not write the complete file to the device cache')
    this.name = 'CacheWriteError'
  }
}

/** Blob → base64（去掉 data: 前缀），Filesystem 只收 base64 字符串 */
const blobToBase64 = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onabort = () => reject(new Error('read aborted'))
    reader.onerror = () => reject(reader.error ?? new Error('read failed'))
    reader.onload = () => {
      const result = String(reader.result ?? '')
      const comma = result.indexOf(',')
      resolve(comma >= 0 ? result.slice(comma + 1) : result)
    }
    reader.readAsDataURL(blob)
  })

// Capacitor serializes each call as JSON. Keep only one bounded payload in flight.
const chunkBytes = 256 * 1024

export async function writeCacheBlob(
  fs: Pick<FilesystemPlugin, 'writeFile' | 'appendFile' | 'stat' | 'deleteFile'>,
  file: { path: string; directory: Directory },
  blob: Blob,
  progress?: (percent: number) => void
) {
  let uri = ''
  let previous = 0
  try {
    // Always truncate on the first write, including for an empty file.
    for (let start = 0; start < blob.size || start === 0; start += chunkBytes) {
      const end = Math.min(start + chunkBytes, blob.size)
      const data = await blobToBase64(blob.slice(start, end))
      if (start === 0) {
        uri = (await fs.writeFile({ ...file, data, recursive: true })).uri
      } else {
        await fs.appendFile({ ...file, data })
      }
      const percent = blob.size ? Math.floor((100 * end) / blob.size) : 100
      if (percent > previous && percent < 100) {
        progress?.(percent)
        previous = percent
      }
    }
    if ((await fs.stat(file)).size !== blob.size) {
      throw new Error('Incomplete cache file')
    }
    progress?.(100)
    return uri
  } catch {
    await fs.deleteFile(file).catch(() => {})
    throw new CacheWriteError()
  }
}
