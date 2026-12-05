/**
 * Minimal ZIP reader used to open .xlsx/.xlsm workbooks without third-party
 * dependencies. Supports stored (0) and deflate (8) entries, which is what
 * spreadsheet writers produce.
 */

import { inflateRawSync } from 'node:zlib'

const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50

function findEndOfCentralDirectory(buffer) {
  const minimum = Math.max(0, buffer.length - 66000)
  for (let offset = buffer.length - 22; offset >= minimum; offset--) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) return offset
  }
  return -1
}

function readEntryData(buffer, entry) {
  const offset = entry.localOffset
  if (offset + 30 > buffer.length || buffer.readUInt32LE(offset) !== LOCAL_SIGNATURE) {
    throw new Error('压缩包条目损坏，无法读取该文件')
  }
  const nameLength = buffer.readUInt16LE(offset + 26)
  const extraLength = buffer.readUInt16LE(offset + 28)
  const start = offset + 30 + nameLength + extraLength
  const end = start + entry.compressedSize
  if (end > buffer.length) throw new Error('压缩包条目超出文件范围')
  const raw = buffer.subarray(start, end)
  if (entry.method === 0) return Buffer.from(raw)
  if (entry.method === 8) return inflateRaw(raw)
  throw new Error(`不支持的压缩方式（${entry.method}）`)
}

function inflateRaw(raw) {
  return inflateRawSync(raw)
}

/**
 * Open a ZIP archive held in memory.
 * @param {Buffer} buffer archive bytes
 * @returns {{ names: string[], has(name: string): boolean, text(name: string): string | null, bytes(name: string): Buffer | null }}
 */
export function openZip(buffer) {
  const eocd = findEndOfCentralDirectory(buffer)
  if (eocd < 0) throw new Error('不是有效的 xlsx 文件（缺少 ZIP 目录）')
  const entryCount = buffer.readUInt16LE(eocd + 10)
  const centralOffset = buffer.readUInt32LE(eocd + 16)
  const entries = new Map()
  let cursor = centralOffset
  for (let index = 0; index < entryCount; index++) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) break
    const method = buffer.readUInt16LE(cursor + 10)
    const compressedSize = buffer.readUInt32LE(cursor + 20)
    const uncompressedSize = buffer.readUInt32LE(cursor + 24)
    const nameLength = buffer.readUInt16LE(cursor + 28)
    const extraLength = buffer.readUInt16LE(cursor + 30)
    const commentLength = buffer.readUInt16LE(cursor + 32)
    const localOffset = buffer.readUInt32LE(cursor + 42)
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength)
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
      throw new Error('不支持 ZIP64 格式的表格文件')
    }
    entries.set(name.replace(/\\/g, '/'), { method, compressedSize, localOffset })
    cursor += 46 + nameLength + extraLength + commentLength
  }
  const names = [...entries.keys()]
  return {
    names,
    has: name => entries.has(name),
    bytes(name) {
      const entry = entries.get(name)
      return entry === undefined ? null : readEntryData(buffer, entry)
    },
    text(name) {
      const data = this.bytes(name)
      return data === null ? null : data.toString('utf8')
    },
  }
}

/** Decode the XML entities spreadsheets use for shared and inline strings. */
export function decodeXmlText(value) {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, decimal) => String.fromCodePoint(Number(decimal)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}
