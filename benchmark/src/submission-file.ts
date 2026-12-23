import fs from 'node:fs'

// Check the opened descriptor and read one extra byte to detect growth without
// ever falling back to an unbounded read or following a submitted link.
export function submissionFile(file: string, cap: number) {
  let fd: number | undefined
  try {
    fd = fs.openSync(
      file,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    )
    const info = fs.fstatSync(fd)
    if (!info.isFile() || info.nlink !== 1) return 'unsafe'
    if (info.size > cap) return 'oversized'
    const buffer = Buffer.allocUnsafe(info.size + 1)
    let offset = 0
    while (offset < buffer.length) {
      const read = fs.readSync(fd, buffer, offset, buffer.length - offset, null)
      if (read === 0) break
      offset += read
    }
    return offset === info.size ? buffer.subarray(0, offset) : 'changed during grading'
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'ENOENT'
      ? 'missing'
      : 'unsafe or unreadable'
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}
