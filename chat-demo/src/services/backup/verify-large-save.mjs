/* eslint-disable no-console -- Playwright forwards progress during the large file checks. */
// node src/services/backup/verify-browser.mjs --large-save
export async function verifyLargeSave() {
  const { backup, db, store, cache, crypto, dav } = window.testModules
  const files = new window.testModules.files.BackupFiles()
  const results = []
  try {
    const check = (ok, label) => {
      if (!ok) {
        throw new Error(label)
      }
      console.info(label)
      results.push(label)
    }
    const count = 2000
    const MiB = 1024 * 1024
    const content = (i) => i + '历史'.repeat(6400)
    const sessions = function* () {
      for (let i = 0; i < count; i++) {
        yield {
          id: 'test-' + i,
          title: 'test-' + i,
          createdAt: 1,
          updatedAt: 1,
          messages: [
            { role: 'user', id: 'question', files: [], createdAt: 1, content: content(i) },
          ],
        }
      }
    }
    for (const session of sessions()) {
      await db.saveSession(session)
    }
    store.useChatStore.setState({ sessions: await db.loadSessionSummaries(), sessionCache: {} })
    const { blob: zip } = await backup.exportHistory()
    check(zip.size > 32 * MiB, 'generated ' + zip.size + ' byte ZIP from 2000 text conversations')
    const file = { path: 'history.zip' }
    const chunks = []
    let removed = false
    const append = async ({ data }) => {
      if (data.length > 349528) {
        throw new Error('oversize bridge call')
      }
      chunks.push(new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))]))
    }
    const fs = {
      async writeFile(opts) {
        chunks.length = 0
        await append(opts)
        return { uri: 'file:///history.zip' }
      },
      appendFile: append,
      async stat() {
        return { size: new Blob(chunks).size }
      },
      async deleteFile() {
        removed = true
      },
    }
    const percent = []
    await cache.writeCacheBlob(fs, file, zip, (p) => percent.push(p))
    check(
      percent.at(-1) === 100 && percent.every((n, i) => !i || percent[i - 1] < n),
      'monotonic progress'
    )
    const copy = new Blob(chunks)
    const equal = async (a, b) => {
      if (a.size !== b.size) {
        return false
      }
      for (let i = 0; i < a.size; i += MiB) {
        const bytes = async (blob) => new Uint8Array(await blob.slice(i, i + MiB).arrayBuffer())
        const x = await bytes(a),
          y = await bytes(b)
        if (!x.every((v, j) => v === y[j])) {
          return false
        }
      }
      return true
    }
    check(await equal(zip, copy), chunks.length + ' bridge writes preserved every byte')
    for (const override of [
      {
        async appendFile() {
          throw new Error('disk full')
        },
      },
      {
        async stat() {
          return { size: 1 }
        },
      },
    ]) {
      removed = false
      const failed = await cache
        .writeCacheBlob({ ...fs, ...override }, file, zip.slice(0, MiB))
        .then(
          () => false,
          () => true
        )
      check(failed && removed, 'partial write rejected and cleaned up: ' + Object.keys(override)[0])
    }
    const pass = 'fixture-only-password'
    // The v1 header, tag, metadata length and empty JSON object occupy 58 bytes.
    const boundary = copy.slice(0, 32 * MiB - 58)
    const legacy = await crypto.sealBackup(boundary, {}, pass, files)
    check(
      legacy.size === 32 * MiB &&
        (await legacy.slice(0, 8).text()) === 'DCHATBK1' &&
        (await equal((await crypto.openBackup(legacy, pass, files)).file, boundary)),
      '32 MiB legacy file remains readable'
    )
    const over = await crypto.sealBackup(new Blob([boundary, 'x']), {}, pass, files)
    check(
      (await over.slice(0, 8).text()) === 'DCHATBK2',
      'one byte over legacy limit switches format'
    )
    const photo = new Blob(
      [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), new Uint8Array(MiB * 9).fill(73)],
      { type: 'image/png' }
    )
    const withPhoto = await db.loadSession('test-0')
    withPhoto.messages[0].files.push({
      id: 'attachment',
      name: 'attachment.png',
      size: photo.size,
      isImage: true,
      mimeType: photo.type,
      serverId: null,
    })
    await db.saveSession(withPhoto, [{ id: 'attachment', blob: photo }])
    store.useChatStore.setState({ sessions: await db.loadSessionSummaries(), sessionCache: {} })
    const portable = await backup.exportPortableHistory(files)
    const encrypted = await crypto.sealBackup(portable.zip, portable.metadata, pass, files)
    check(
      (await encrypted.slice(0, 8).text()) === 'DCHATBK2',
      'large backup uses framed encryption'
    )
    await dav.putEncryptedBackup(window.davAccount, encrypted)
    const opened = await crypto.openBackup(
      await dav.getEncryptedBackup(window.davAccount, files),
      pass,
      files
    )
    check(await equal(opened.file, portable.zip), 'HTTPS WebDAV recovered every ZIP byte')
    const frame = MiB + 16
    for (const [label, blob] of [
      ['truncation', encrypted.slice(0, -1)],
      [
        'reordering',
        new Blob([
          encrypted.slice(0, 36),
          encrypted.slice(36 + frame, 36 + 2 * frame),
          encrypted.slice(36, 36 + frame),
          encrypted.slice(36 + 2 * frame),
        ]),
      ],
      [
        'corruption',
        new Blob([
          encrypted.slice(0, -1),
          new Uint8Array([new Uint8Array(await encrypted.slice(-1).arrayBuffer())[0] ^ 1]),
        ]),
      ],
    ]) {
      check(
        await crypto.openBackup(blob, pass, files).then(
          () => false,
          (e) => ['format', 'decrypt'].includes(e.problem)
        ),
        'rejected ' + label
      )
    }
    check(
      (await backup.importHistory(new File([copy], file.path))) === count,
      'imported local ZIP with all 2000 conversations'
    )
    check(
      (await backup.restorePortableHistory(opened.file, opened.metadata)) === count,
      'restored all 2000 conversations via WebDAV'
    )
    await files.close()
    const summaries = await db.loadSessionSummaries()
    const restoredPhoto = (
      await db.loadSession(summaries.find((item) => item.title === 'test-0').id)
    ).messages[0].files[0]
    check(
      await equal(await db.loadFile(restoredPhoto.id), photo),
      'attachment survives release of decrypted file'
    )
    for (const summary of summaries) {
      const session = await db.loadSession(summary.id)
      if (session.messages[0].content !== content(Number(session.title.slice(5)))) {
        throw new Error('message mismatch')
      }
    }
    check(summaries.length === count, 'verified restored text for all conversations')
    return results
  } finally {
    await files.close()
  }
}

export async function verifyMaximumTransfer(size) {
  const { crypto, dav } = window.testModules
  const MiB = 1024 * 1024
  const pass = 'maximum-transfer-test'
  const files = new window.testModules.files.BackupFiles()
  const results = []
  try {
    const check = (ok, label) => {
      if (!ok) {
        throw new Error(label)
      }
      console.info(label)
      results.push(label)
    }
    const equal = async (a, b) => {
      if (a.size !== b.size) {
        return false
      }
      for (let i = 0; i < a.size; i += MiB) {
        const bytes = async (blob) => new Uint8Array(await blob.slice(i, i + MiB).arrayBuffer())
        const x = await bytes(a),
          y = await bytes(b)
        if (!x.every((v, j) => v === y[j])) {
          return false
        }
      }
      return true
    }
    const maximum = new Blob(Array(size).fill(new Blob([new Uint8Array(MiB).fill(173)]))).slice(
      0,
      size * MiB - 36 - size * 16 - 4 - 2
    )
    if (size === 1024) {
      const tooBig = new Blob([maximum, 'x'])
      check(
        await crypto.sealBackup(tooBig, {}, pass, files).then(
          () => false,
          (e) => e.problem === 'large'
        ),
        'rejected one byte above 1 GiB ciphertext limit'
      )
    }
    console.info('starting ' + size + ' MiB')
    const atLimit = await crypto.sealBackup(maximum, {}, pass, files)
    await dav.putEncryptedBackup(window.davAccount, atLimit)
    const downloaded = await dav.getEncryptedBackup(window.davAccount, files)
    check(
      downloaded.size === size * MiB &&
        (await equal((await crypto.openBackup(downloaded, pass, files)).file, maximum)),
      size + ' MiB ciphertext round trip via HTTPS'
    )
    return results
  } finally {
    await files.close()
  }
}

// Exercise the real store, ZIP, HTTPS and restore paths together with a 96 MiB JS heap.
export async function verifyFullHistory() {
  const { backup, storage, store, db, files, crypto, dav, cache } = window.testModules
  const results = []
  const check = (ok, label) => {
    if (!ok) {
      throw new Error(label)
    }
    results.push(label)
    console.info(label)
  }
  const count = 2000
  const text = (i) => i + ':' + ('大文件备份验证' + String(i).padStart(4, '0')).repeat(21360)
  for (let i = 0; i < count; i++) {
    const id = 'record-' + i
    await db.saveSession({
      id,
      title: id,
      createdAt: i + 1,
      updatedAt: i + 1,
      messages: [{ role: 'user', id: 'q', files: [], createdAt: i + 1, content: text(i) }],
    })
  }
  store.useChatStore.setState({ sessions: await db.loadSessionSummaries(), sessionCache: {} })
  check(store.useChatStore.getState().sessions.length === count, 'seeded 2000 large conversations')
  const local = await backup.exportHistory()
  check(
    local.blob.size > 1e9 && local.blob.size < 2 ** 30,
    local.blob.size + ' byte persisted local ZIP'
  )
  const reread = (await storage.readBackup()).blob
  let written = 0
  const append = async ({ data }) => {
    const bytes = atob(data)
    if (bytes.length > 262144) {
      throw new Error('bridge call too large')
    }
    written += bytes.length
  }
  await cache.writeCacheBlob(
    {
      async writeFile(opts) {
        await append(opts)
        return { uri: 'file:///fixture.zip' }
      },
      appendFile: append,
      async stat() {
        return { size: written }
      },
      async deleteFile() {
        throw new Error('unexpected abort')
      },
    },
    { path: 'fixture.zip' },
    reread
  )
  check(written === reread.size, 'all local bytes readable after IndexedDB persistence')
  const temp = new files.BackupFiles()
  const pass = 'big-history-test'
  try {
    const portable = await backup.exportPortableHistory(temp)
    const sealed = await crypto.sealBackup(portable.zip, portable.metadata, pass, temp)
    check(sealed.size > 1e9 && sealed.size <= 2 ** 30, sealed.size + ' encrypted bytes')
    await dav.putEncryptedBackup(window.davAccount, sealed)
    const downloaded = await dav.getEncryptedBackup(window.davAccount, temp)
    check(downloaded.size === sealed.size, 'full HTTPS PUT and GET')
    const opened = await crypto.openBackup(downloaded, pass, temp)
    check(
      opened.file.size === portable.zip.size,
      'decrypted all frames with original ZIP and ciphertext still held'
    )
    check(
      (await backup.restorePortableHistory(opened.file, opened.metadata)) === count,
      'restored 2000 conversations and generated safety snapshot'
    )
    // Re-read the other live files after restore. The temporary files stay leased.
    for (const blob of [portable.zip, sealed, downloaded, opened.file, reread]) {
      if ((await blob.slice(-1024).arrayBuffer()).byteLength !== 1024) {
        throw new Error('unreadable live file')
      }
    }
    check(true, 'five simultaneous large files remain readable')
  } finally {
    await temp.close()
  }
  const summaries = await db.loadSessionSummaries()
  const seen = new Set()
  for (const summary of summaries) {
    const s = await db.loadSession(summary.id)
    const i = Number(s.title.slice(7))
    if (!Number.isInteger(i) || i < 0 || i >= count || s.messages[0].content !== text(i)) {
      throw new Error('text mismatch')
    }
    seen.add(i)
  }
  check(seen.size === count, 'all 2000 distinct restored messages match the original text')
  const root = await navigator.storage.getDirectory()
  const directory = await root.getDirectoryHandle('deepchat-history-spool-v1')
  for await (const name of directory.keys()) {
    throw new Error('leaked temporary file ' + name)
  }
  check(true, 'no temporary OPFS files left')
  return results
}
