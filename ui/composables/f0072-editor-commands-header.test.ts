// ЗАМОК F-0072 (QF-D3) — ШАПКА editor-commands.ts ОПИСЫВАЕТ КОД ТАКИМ, КАКОЙ ОН ЕСТЬ.
//
// Находка: шапка реестра команд обещала поле `hotkey`, которое «заведёт NP6.2», — NP6.2 закрыт без
// него, и следующий читатель искал бы потребителя, которого нет. Решение владельца QF-D3 «Править
// комментарий (Recommended)»: шапка описывает, где хоткеи живут на самом деле; поведение не меняется.
//
// Замок сверяет шапку с КОДОМ, а не с текстом-эталоном (образец — буквенный замок T-104):
//   1. каждое имя, которым шапка называет дом хоткеев, существует там, где она его поселила
//      (объявлено или экспортируется в названном файле) — переименование или переезд краснеет здесь;
//   2. «поля `hotkey` у команды реестра нет» сказано ровно тогда, когда его нет в типе EditorCommand:
//      появится поле — замок потребует обновить шапку;
//   3. в абзаце о хоткеях нет обещаний будущего («заведёт», «появится»…) — обещание без шага, который
//      его исполнит, и было находкой;
//   4. «`MenuNode.shortcut` никто не заполняет» — правда: вне объявления типа поле не пишет никто.
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { describe, expect, test } from 'bun:test'

const UI = resolve(import.meta.dir, '..')
const read = (aRel: string): string => readFileSync(join(UI, aRel), 'utf8')

/** Шапка — ведущие строки `//` до первого не-комментария, без маркеров и с выпрямленными переносами. */
function headerOf(aSource: string): string {
  const lines: string[] = []
  for (const line of aSource.split(/\r?\n/)) {
    if (!line.startsWith('//')) break
    lines.push(line.replace(/^\/\/\s?/, ''))
  }
  return lines.join('\n')
}
const flat = (aText: string): string => aText.replace(/\s+/g, ' ').trim()

/** Абзац шапки о хоткеях: первый пункт списка «Границы», где речь о хоткеях, — как бы он ни начинался
 *  (до QF5 это был пункт «Существующие ~55 хоткеев…», и замок обязан краснеть на нём по существу). */
function hotkeyParagraphOf(aHeader: string): string | null {
  const bullets = aHeader.split(/\n\s*\*\s/).slice(1).map((aBullet) => aBullet.split(/\n\s*\n/)[0]!)
  const found = bullets.find((aBullet) => /хотке/iu.test(aBullet))
  return found === undefined ? null : flat(found)
}

/** Поля типа EditorCommand — из исходника, чтобы правило 2 следовало за кодом. */
function editorCommandFields(aSource: string): string[] {
  const m = /export interface EditorCommand \{([\s\S]*?)\n\}/.exec(aSource)
  if (m === null) throw new Error('editor-commands.ts: интерфейс EditorCommand не найден')
  return [...m[1]!.matchAll(/^\s*(?:readonly\s+)?(\w+)\??\s*:/gm)].map((aM) => aM[1]!)
}

/** Где шапка поселила каждое имя — и чем это имя объявлено там. */
const HOMES: readonly { readonly name: string; readonly file: string; readonly decl: RegExp }[] = [
  { name: 'TRACKS_HOTKEYS', file: 'components/TracksPanel.vue', decl: /\bconst TRACKS_HOTKEYS\b/ },
  { name: 'EDITOR_HOTKEYS', file: 'components/TrackEditorView.vue', decl: /\bconst EDITOR_HOTKEYS\b/ },
  { name: 'HotkeyCommand', file: 'composables/editor-hotkeys.ts', decl: /\bexport interface HotkeyCommand\b/ },
  { name: 'findHotkeyCommand', file: 'composables/editor-hotkeys.ts', decl: /\bexport function findHotkeyCommand\b/ },
  { name: 'buildHotkeyHelp', file: 'composables/editor-hotkeys.ts', decl: /\bexport function buildHotkeyHelp\b/ },
  { name: 'withHotkey', file: 'components/TracksPanel.vue', decl: /\bfunction withHotkey\b/ },
]

const SOURCE = read('composables/editor-commands.ts')
const HEADER = headerOf(SOURCE)
const PARAGRAPH = hotkeyParagraphOf(HEADER)

describe('F-0072 (QF-D3): шапка editor-commands.ts сверена с кодом', () => {
  test('предпосылка: шапка и её абзац о хоткеях найдены', () => {
    expect(HEADER.length).toBeGreaterThan(200)
    expect(PARAGRAPH).not.toBeNull()
  })

  test('каждое имя дома хоткеев названо в абзаце вместе с файлом и существует в этом файле', () => {
    const problems: string[] = []
    for (const home of HOMES) {
      const base = home.file.split('/').pop()!
      if (!PARAGRAPH!.includes(home.name)) problems.push(`шапка не называет ${home.name}`)
      if (!PARAGRAPH!.includes(base)) problems.push(`шапка не называет файл ${base}`)
      if (!home.decl.test(read(home.file))) problems.push(`${home.name} не объявлен в ${home.file}`)
    }
    expect(problems).toEqual([])
  })

  test('«поля `hotkey` у команды реестра нет» сказано ровно тогда, когда его нет в типе EditorCommand', () => {
    const hasField = editorCommandFields(SOURCE).includes('hotkey')
    const saysAbsent = /поля `hotkey` у команды реестра нет/.test(PARAGRAPH!)
    // Красное здесь при появившемся поле — не поломка, а требование обновить шапку (F-0072).
    expect({ hasField, saysAbsent }).toEqual({ hasField, saysAbsent: !hasField })
  })

  test('в абзаце о хоткеях нет обещаний будущего — обещание без исполнителя и было находкой', () => {
    // Границы слова — по буквам Unicode: `\b` в JS считает словом только ASCII и с кириллицей не срабатывает.
    const promises = PARAGRAPH!.match(/(?<!\p{L})(?:заведёт|заведут|заведётся|заведется|появится|появятся|будет заведен\p{L}*|добавит|добавят)(?!\p{L})/giu) ?? []
    expect(promises).toEqual([])
  })

  test('«`MenuNode.shortcut` никто не заполняет» — вне объявления типа поле не пишет ни один исходник', () => {
    expect(PARAGRAPH!).toContain('MenuNode.shortcut')
    expect(read('components/app-menu/menu-node.ts')).toMatch(/\bshortcut\?\s*:/)
    const writers: string[] = []
    const walk = (aDir: string): void => {
      for (const entry of readdirSync(join(UI, aDir), { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
        const rel = aDir === '' ? entry.name : `${aDir}/${entry.name}`
        if (entry.isDirectory()) walk(rel)
        else if (/\.(?:ts|vue)$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) && rel !== 'components/app-menu/menu-node.ts') {
          if (/\bshortcut\s*:/.test(read(rel))) writers.push(rel)
        }
      }
    }
    walk('')
    expect(writers).toEqual([])
  })
})
