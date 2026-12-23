import { spoolBlob, spoolIndexedDB, type OwnedBlob } from '../chat/history/spool.js'

// OPFS files require a lease until the last read. Durable archives and worker
// results must instead survive a page closing or a worker being terminated.
export class BackupFiles {
  private readonly files = new Set<OwnedBlob>()

  async write(source: AsyncIterable<Uint8Array>) {
    const file = await spoolBlob(source)
    this.files.add(file)
    return file.blob
  }

  async close() {
    await Promise.allSettled(Array.from(this.files, (file) => file.dispose()))
    this.files.clear()
  }
}

// Copy before requesting the next part: the crypto producer clears its plaintext
// and the ZIP writer can reuse buffers. Bound both the queue and the number of writes.
async function* blocks(source: AsyncIterable<Uint8Array>) {
  const block = new Uint8Array(1024 * 1024)
  let used = 0
  for await (const chunk of source) {
    for (let offset = 0; offset < chunk.length; ) {
      const n = Math.min(block.length - used, chunk.length - offset)
      block.set(chunk.subarray(offset, offset + n), used)
      used += n
      offset += n
      if (used === block.length) {
        yield block
        used = 0
      }
    }
  }
  if (used) {
    yield block.subarray(0, used)
  }
}

export async function collectBackup(source: AsyncIterable<Uint8Array>, files?: BackupFiles) {
  const iterator = blocks(source)
  try {
    const first = await iterator.next()
    if (first.done) {
      return new Blob()
    }
    if (first.value.length < 1024 * 1024) {
      return new Blob([first.value])
    }
    const all = async function* (head: Uint8Array) {
      yield head
      yield* iterator
    }
    const chunks = all(first.value)
    return files ? await files.write(chunks) : (await spoolIndexedDB(chunks)).blob
  } finally {
    await iterator.return(undefined)
  }
}
