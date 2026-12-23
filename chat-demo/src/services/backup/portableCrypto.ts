import { collectBackup, type BackupFiles } from './backupFiles.js'
// Keep small archives readable by v1 clients. Never decrypt a large v1 payload in one pass.
const legacyLimit = 32 * 1024 * 1024
export const MAX_PORTABLE_BYTES = 1024 * 1024 * 1024
const frameSize = 1024 * 1024
const tagSize = 16
const framedMagic = new TextEncoder().encode('DCHATBK2')
const MAX_METADATA = 4 * 1024 * 1024
const magic = new TextEncoder().encode('DCHATBK1')
const headerSize = magic.length + 16 + 12
const encoder = new TextEncoder()
export type BackupProblem =
  | 'address'
  | 'credentials'
  | 'network'
  | 'missing'
  | 'server'
  | 'password'
  | 'decrypt'
  | 'format'
  | 'large'
  | 'unavailable'
  | 'local'
export class PortableError extends Error {
  constructor(readonly problem: BackupProblem) {
    super(problem)
    this.name = 'PortableError'
  }
}
const derive = async (password: string, header: Uint8Array<ArrayBuffer>) => {
  if (!globalThis.crypto?.subtle) {
    throw new PortableError('unavailable')
  }
  if (!password || password.length > 1024) {
    throw new PortableError('password')
  }
  const material = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, [
    'deriveKey',
  ])
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: header.subarray(8, 24), iterations: 600000 },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  )
}
const params = (header: Uint8Array<ArrayBuffer>) => ({
  name: 'AES-GCM',
  iv: header.subarray(24),
  additionalData: header,
  tagLength: 128,
})

// v2: magic | fresh 16-byte KDF salt | 8-byte nonce prefix | uint32 plaintext size.
// Every frame authenticates the complete header. Its position determines the IV,
// and the authenticated size fixes the exact number and length of frames.
function frameParams(header: Uint8Array<ArrayBuffer>, index: number) {
  const iv = header.slice(24)
  new DataView(iv.buffer).setUint32(8, index)
  return { ...params(header), iv }
}

const framedSize = (size: number) => headerSize + size + Math.ceil(size / frameSize) * tagSize

export async function sealBackup(
  zip: Blob,
  metadata: unknown,
  password: string,
  files?: BackupFiles
): Promise<Blob> {
  if (password.length < 10 || password.length > 1024) {
    throw new PortableError('password')
  }
  const json = encoder.encode(JSON.stringify(metadata))
  const size = 4 + json.length + zip.size
  const framed = size + headerSize + tagSize > legacyLimit
  if (json.length > MAX_METADATA || framedSize(size) > MAX_PORTABLE_BYTES) {
    throw new PortableError('large')
  }
  const header = crypto.getRandomValues(new Uint8Array(headerSize))
  header.set(framed ? framedMagic : magic)
  if (framed) {
    new DataView(header.buffer).setUint32(32, size)
  }
  const key = await derive(password, header)
  const length = new ArrayBuffer(4)
  new DataView(length).setUint32(0, json.length)
  const payload = new Blob([length, json, zip])
  async function* encrypted() {
    yield header
    const step = framed ? frameSize : size
    for (let start = 0; start < size; start += step) {
      const plain = await payload.slice(start, start + step).arrayBuffer()
      try {
        const algorithm = framed ? frameParams(header, start / step) : params(header)
        yield new Uint8Array(await crypto.subtle.encrypt(algorithm, key, plain))
      } finally {
        new Uint8Array(plain).fill(0)
      }
    }
  }
  const result = await collectBackup(encrypted(), files)
  return result.slice(0, result.size, 'application/octet-stream')
}

export async function openBackup(blob: Blob, password: string, files?: BackupFiles) {
  if (blob.size > MAX_PORTABLE_BYTES) {
    throw new PortableError('large')
  }
  const header = new Uint8Array(await blob.slice(0, headerSize).arrayBuffer())
  const framed = framedMagic.every((b, i) => header[i] === b)
  if (
    blob.size < headerSize + tagSize + 5 ||
    (!framed && !magic.every((b, i) => header[i] === b))
  ) {
    throw new PortableError('format')
  }
  if (!framed && blob.size > legacyLimit) {
    throw new PortableError('large')
  }
  if (framed && framedSize(new DataView(header.buffer).getUint32(32)) !== blob.size) {
    throw new PortableError('format')
  }
  const key = await derive(password, header)
  async function* decrypted() {
    const step = framed ? frameSize + tagSize : blob.size
    for (let start = headerSize; start < blob.size; start += step) {
      const cipher = await blob.slice(start, start + step).arrayBuffer()
      const algorithm = framed ? frameParams(header, (start - headerSize) / step) : params(header)
      const plain = await crypto.subtle.decrypt(algorithm, key, cipher).catch(() => {
        throw new PortableError('decrypt')
      })
      try {
        yield new Uint8Array(plain)
      } finally {
        new Uint8Array(plain).fill(0)
      }
    }
  }
  const payload = await collectBackup(decrypted(), files)
  try {
    const n = new DataView(await payload.slice(0, 4).arrayBuffer()).getUint32(0)
    if (!n || n > MAX_METADATA || n + 4 >= payload.size) {
      throw new PortableError('format')
    }
    const metadata: unknown = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(await payload.slice(4, 4 + n).arrayBuffer())
    )
    return {
      metadata,
      file: new File([payload.slice(4 + n)], 'history.zip', { type: 'application/zip' }),
    }
  } catch (error) {
    if (error instanceof DOMException && error.name === 'NotReadableError') {
      throw new PortableError('local')
    }
    throw new PortableError('format')
  }
}
