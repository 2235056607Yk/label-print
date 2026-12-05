/**
 * Portable label-template snapshots.
 *
 * A template contains layout and column-name rules only. It deliberately omits
 * table paths, printer names, label text, and source rows, so the A1 console
 * can help a new computer reproduce the layout without receiving business
 * data from the original workspace.
 */

import { createHash } from 'node:crypto'

const SLOTS = ['title', 'line1', 'line2', 'line3', 'footer']

function text(value, maximum = 160) {
  return typeof value === 'string' ? value.trim().slice(0, maximum) : ''
}

function number(value, minimum, maximum, fallback) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? Math.min(maximum, Math.max(minimum, parsed)) : fallback
}

function elements(value) {
  if (!Array.isArray(value)) return []
  return value.slice(0, 20).map(item => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return null
    const out = {}
    for (const key of ['slot', 'align']) {
      const itemValue = text(item[key], 30)
      if (itemValue !== '') out[key] = itemValue
    }
    for (const key of ['xMm', 'yMm', 'widthMm', 'heightMm', 'fontPt']) {
      const itemValue = Number(item[key])
      if (Number.isFinite(itemValue)) out[key] = Math.round(itemValue * 100) / 100
    }
    if (item.bold === true) out.bold = true
    return Object.keys(out).length === 0 ? null : out
  }).filter(Boolean)
}

/**
 * Build a privacy-minimised, portable template definition.
 * @param {object} config workspace config
 * @returns {object} versioned template snapshot, without a path/printer/data
 */
export function portableTemplate(config) {
  const mapping = {}
  for (const slot of SLOTS) {
    const column = text(config?.mapping?.[slot])
    if (column !== '') mapping[slot] = column
  }
  const copiesMode = config?.copiesMode === 'column' ? 'column' : 'per-row'
  const out = {
    schema: 1,
    mapping,
    copiesMode,
    copiesColumn: copiesMode === 'column' ? text(config?.copiesColumn) : '',
    labelWidthMm: number(config?.labelWidthMm, 20, 300, 60),
    labelHeightMm: number(config?.labelHeightMm, 15, 300, 40),
    elements: elements(config?.elements),
  }
  return out
}

/** @param {object} template portable template snapshot @returns {string} stable id */
export function templateId(template) {
  return createHash('sha256').update(JSON.stringify(template)).digest('hex').slice(0, 16).toUpperCase()
}

/** @param {object} template portable template snapshot @returns {string} Chinese setup prompt */
export function reconstructionPrompt(template) {
  const map = SLOTS
    .filter(slot => typeof template?.mapping?.[slot] === 'string' && template.mapping[slot] !== '')
    .map(slot => `${slot} ← ${template.mapping[slot]}`)
  const quantity = template?.copiesMode === 'column'
    ? `数量按「${template.copiesColumn}」列`
    : '每行一张'
  const elementsText = Array.isArray(template?.elements) && template.elements.length > 0
    ? `；含 ${template.elements.length} 个自定义版式元素（请使用下方模板 JSON 保留）`
    : ''
  return [
    '请在当前工作区复刻下面的标签打印模板：',
    `标签尺寸：${template?.labelWidthMm} × ${template?.labelHeightMm} mm；${quantity}。`,
    `字段映射：${map.length === 0 ? '无' : map.join('；')}。${elementsText}`,
    '先用 list_printers 选择这台电脑的实际标签打印机；再调用 label_setup 保存配置。',
    '请不要沿用原电脑的表格路径或打印机名称；请让我提供本机表格，并先 dryRun 核对。',
  ].join('\n')
}
