// Проба QA-I49 (2026-09-07): ЧТО именно даёт Sleep(100) в опросе stdin движка — измерить, а не
// выводить. Два вопроса: (1) «холостой» движок (после load давно тихо): start и stop двумя записями
// с промежутком g мс — как часто стоп попадает в тот же буфер и отменяет старт? (2) путь 2Б из
// ESC3.1 (start сразу по ack на load, stop через g): то же. Сравниваем базовый exe и мутант с
// Sleep(10).
//
// РАСШИРЕНИЕ ESR0.2 (план MindWaveCore/docs/engine-stdin-reader, решение ESR-D9): «сначала измерить
// тем же инструментом — и цену тоже». ESR0.2 (база) и ESR2.2 (после переделки) обязаны лечь ОДНОЙ
// таблицей, поэтому все четыре величины меряются здесь, а не тремя разными скриптами:
//   * `ack`   — ЗАДЕРЖКА ОТВЕТА. Форма будущего замка задана ESR-D7 (3): 50 команд `unknown` ПО
//               ОДНОЙ, каждая после ack предыдущей, со СЛУЧАЙНОЙ паузой 400–500 мс. Пачкой мерить
//               нельзя: несколько строк уходят движку одним чтением, и базовый exe позеленел бы
//               незаслуженно. Порог замка будет p90 ≤ 25 мс (база p90 ≈ 90); медиана печатается.
//   * `idle`/`load` — ПОЛОСА ОТМЕНЫ НА ДВИЖКЕ (прежние режимы). ESR-D7 (1) требует считать пары
//               «состоявшимися»: промежуток меряется `performance.now()` вокруг ОБЕИХ записей, и
//               пара, чей фактический промежуток ушёл дальше заданного + 30 мс, в знаменатель не
//               идёт — иначе подтормозивший планировщик выглядел бы как расширение полосы.
//   * `app`   — ПОЛОСА МЕЖДУ ЩЕЛЧКАМИ ЧЕРЕЗ ПРИЛОЖЕНИЕ (ESC3.1: 180/200/250/300 мс) на ветках
//               старта: холодной (`load` → ack → `start`) и быстрой
//               (`canStartLoadedFileDirectly`). Шкалы разные и мешать их нельзя: промежуток на
//               движке ≈ промежуток щелчков − время `load`. Ветки перечислены ниже — их ТРИ.
//   * `first` — ЦЕНА: время от щелчка до ПЕРВОГО `playback_progress`, медиана из 10 на ветку. Без
//               неё PAUSE предъявляет половину размена (ESR-D9).
//
// ПОЧЕМУ `app`/`first` СУДЯТ ПО СЫРОМУ stdout ДВИЖКА, А НЕ ПО СОБЫТИЯМ СЕССИИ. `forwardStream`
// (`gnaural-session.ts` ~769) при `stopping` МОЛЧА отбрасывает `playback_progress`, а охранники в
// `handleAck` отбрасывают подтверждение неактуального `start`. То есть «звук был/не был» по
// событиям сессии не виден в принципе. Поэтому `Bun.spawn` оборачивается тройником: настоящий
// процесс порождается настоящим `Bun.spawn`, его stdout делится `tee()` — одна половина уходит
// сессии нетронутой, вторую проба читает сама с метками `performance.now()`. Заодно
// записывается всё, что сессия пишет в stdin: этим проверяется, что быстрая ветка действительно
// быстрая (повторного `load` не было). Подмена ровно одного шва — приём из
// `gnaural-fake-engine.ts`; продуктовый код не меняется ни на строку.
//
// ТРИ ВЕТКИ СТАРТА, И МЕШАТЬ ИХ НЕЛЬЗЯ (уточнение владельца к ESR-D9, ревью ESR0.2).
//   * `cold` — ЖИВОЙ процесс: движок холост после стопа, файл у него загружен, но сессия ОБЯЗАНА
//     послать `load` заново. Именно это ESR-D9 называет холодной веткой («`load` → ack → `start`»),
//     и только для неё верна формула «промежуток на движке ≈ промежуток щелчков − время `load`»:
//     порождение процесса и `server_ready` в неё НЕ входят. Вынуждается сдвигом mtime — у КОПИИ
//     фикстуры во временном каталоге, а не у отслеживаемого оригинала (почему именно копия и
//     почему копируется весь каталог — у `makeProbeFixture` ниже); `canStartLoadedFileDirectly`
//     требует `loadedFileMtimeMs === currentMtimeMs` (`gnaural-session.ts` ~428–433).
//     ПРОВЕРЕНО ПО КОДУ (а не по памяти): ветка `pendingRestartRequest` в `start()` — это перезапуск
//     ПОВЕРХ ИГРАЮЩЕГО, и охраняется она ТОЛЬКО условием `currentTransportState !== "idle"`
//     (`gnaural-session.ts` ~416), от mtime не зависит вовсе. На холостом движке сдвинутый mtime
//     уводит ровно в `transitionToLoading` → `beginStartSequence` (там `staleRevision` истинен) →
//     `load`. То есть меряется цена `load`, а не цена перезапуска.
//   * `fast` — `canStartLoadedFileDirectly`: тот же файл, тот же mtime, процесс жив; `load` не
//     уходит вовсе.
//   * `spawn` — НОВАЯ сессия на каждый повтор: spawn + `server_ready` + `load` + `start`. Это цена
//     ПЕРВОГО Пуска после запуска приложения — отдельная величина, в формулу ESR-D9 не входящая,
//     поэтому в умолчание `--branch` она НЕ включена и зовётся явно `--branch=spawn`.
// Контроль ветки во всех трёх случаях один: по ЗАПИСЯМ В STDIN — уходил `load` или нет. Ветка,
// оказавшаяся не той, даёт исключение, а не тихо другую строку в таблице.
//
// РАСШИРЕНИЕ ESR1.2 (шаг «START_CANCEL_GRACE_MS как опциональная надстройка», решение ESR-D4).
// Полоса отмены на движке стала суммой ДВУХ слагаемых: явная пауза START_CANCEL_GRACE_MS плюс
// бесплатное окно открытия устройства. Обе стороны размена обязаны меряться ОДНИМ инструментом,
// поэтому ширина паузы задаётся здесь доводом `--grace=N`, а не пересборкой движка: довод кладёт
// движку переменную окружения GNAURAL_START_CANCEL_GRACE_MS.
//
// ДОСТАВЛЯЕТСЯ ОНА ДВУМЯ РАЗНЫМИ СПОСОБАМИ, И ЭТО НЕ ПЕРЕСТРАХОВКА (дефект найден на замерах
// ESR2.2). Присваивание `process.env.X` ПОСЛЕ старта процесса видит не всякий способ породить
// ребёнка. Измерено под Bun 1.3.11, `cmd /c echo [%MWTEST%]` после `process.env.MWTEST='1'`:
//   node:child_process.spawn (асинхронный) — [1]        ← режимы idle/load/ack работают
//   Bun.spawn без опции env                 — [%MWTEST%] ← режимы app/first НЕ работали
//   Bun.spawn с env: {...process.env}       — [1]
//   node:child_process.spawnSync            — [%MWTEST%] (здесь не используется, для полноты)
// То есть `Bun.spawn` без `env` отдаёт ребёнку окружение, снятое при старте процесса пробы, а не
// текущее содержимое `process.env`. Половина пробы над приложением идёт именно через `Bun.spawn`
// (`gnaural-session.ts` ~682, `env` там не задаётся вовсе и задаваться не должен — продуктовый код
// не меняется), поэтому переменную ей подкладывает ТРОЙНИК: `installSpawnTap` расширяет опции
// настоящего `Bun.spawn`. Одного `process.env` хватает только половине над сырым движком.
//
// ЗНАЧЕНИЕ ПРОВЕРЯЕТСЯ, А НЕ ПРЕДПОЛАГАЕТСЯ. Движок печатает ПРИНЯТУЮ ширину полем
// `server_ready.startCancelGraceMs`, и проба падает, если оно разошлось с заказанным. Без этой
// проверки «полоса не сдвинулась» было бы неотличимо от «переменная не дошла» или «движок старее
// ESR1.2», и в evidence легла бы таблица не о том. Метка exe в каждой строке отчёта несёт `[gN]` —
// две таблицы с разным N не имеют права слиться. Пауза стоит ТОЛЬКО в ветке `start`, поэтому
// `--only=ack` при `--grace=100` обязан дать те же задержки ack, что и при 0: дешёвая
// самопроверка самой ручки.
//
// Запуск (режимы гоняются ПО ОДНОМУ, `app`/`first` открывают звуковое устройство):
//   bun server/probe-stdin-poll-band.ts <Gnaural.exe> [--only=idle,load,ack,app,first]
//        [--idle=30,50,80,150] [--load=150,200,250] [--app=180,200,250,300]
//        [--branch=cold,fast,spawn] [--n=<повторов>] [--grace=<мс>]
// `--only` по умолчанию `idle,load` — прежнее поведение пробы. `--n` ПЕРЕОПРЕДЕЛЯЕТ число повторов
// сразу во всех режимах; без него у каждого режима свой умолчательный объём (idle/load 20, ack 50,
// app 5, first 10; у `load` это ровно прежние Math.max(3, N/4) при N=20) — так дымовой прогон
// делается одним `--n=2`. `--grace` по умолчанию 0: движок ведёт себя ровно как на ESR1.1b.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { cpSync, existsSync, mkdtempSync, rmSync, utimesSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"

import { createGnauralSession, type GnauralSession } from "./gnaural-session"
import type { AudioServerEvent } from "./protocol"

const USAGE =
  "usage: bun server/probe-stdin-poll-band.ts <Gnaural.exe> [--only=idle,load,ack,app,first] " +
  "[--idle=…] [--load=…] [--app=…] [--branch=cold,fast,spawn] [--n=…] [--grace=…]"

const exeArg = process.argv[2]
if (exeArg === undefined || exeArg.startsWith("--")) throw new Error(USAGE)
const exe = resolve(exeArg)
if (!existsSync(exe)) throw new Error(`нет такого exe: ${exe}`)
// Сессия НЕ принимает путь к движку доводом: её конструктор зовёт resolveGnauralExecutablePath(), а
// тот читает GNAURAL_EXE в момент вызова (`gnaural-path.ts`). Проставляем здесь — тогда режимы над
// сессией меряют РОВНО ТОТ ЖЕ exe, что и режимы над сырым движком, и сравнение двух exe честное.
process.env.GNAURAL_EXE = exe

const arg = (aName: string): string | undefined => {
  const found = process.argv.find((a) => a.startsWith(`--${aName}=`))
  return found === undefined ? undefined : found.slice(aName.length + 3)
}
const nums = (aText: string): number[] => aText.split(",").map(Number).filter((v) => Number.isFinite(v))
const words = (aText: string): string[] => aText.split(",").map((s) => s.trim()).filter((s) => s !== "")

const only = new Set(words(arg("only") ?? "idle,load"))
const idleGaps = nums(arg("idle") ?? "30,50,80,150")
const loadGaps = nums(arg("load") ?? "150,200,250")
const appGaps = nums(arg("app") ?? "180,200,250,300")
const branches = words(arg("branch") ?? "cold,fast")
const nOverride = arg("n") === undefined ? undefined : Number(arg("n"))
/** Умолчательный объём у каждого режима свой; `--n` переопределяет их все (для дымовых прогонов). */
const reps = (aDefault: number): number => nOverride ?? aDefault

// Опечатка в доводе НЕ ИМЕЕТ ПРАВА тихо превратиться в другой замер: `--branch=hot` иначе прошёл бы
// как холодная ветка, а `--only=аck` (кириллическая «а») — как «ничего не мерить», и в evidence
// легла бы таблица не о том. Числа этой пробы идут в PAUSE, поэтому падаем сразу.
const KNOWN_MODES = ["idle", "load", "ack", "app", "first"]
const unknownModes = [...only].filter((m) => !KNOWN_MODES.includes(m))
if (unknownModes.length > 0) throw new Error(`неизвестный режим в --only: ${unknownModes.join(",")}. ${USAGE}`)
const KNOWN_BRANCHES = ["cold", "fast", "spawn"]
const unknownBranches = branches.filter((b) => !KNOWN_BRANCHES.includes(b))
if (unknownBranches.length > 0) throw new Error(`неизвестная ветка в --branch: ${unknownBranches.join(",")}. ${USAGE}`)
if (nOverride !== undefined && !(Number.isInteger(nOverride) && nOverride > 0)) {
  throw new Error(`--n должен быть целым положительным, получено «${arg("n")}»`)
}
for (const [name, gaps] of [["idle", idleGaps], ["load", loadGaps], ["app", appGaps]] as const) {
  if (only.has(name) && gaps.length === 0) throw new Error(`режим ${name} включён, но список промежутков пуст`)
}

// ESR1.2, ШИРИНА ЯВНОЙ ПАУЗЫ ОТМЕНЫ. Проверка строгая (только цифры): `Number` принял бы и
// `--grace=` (пустое → 0), и `--grace=12.5`, и ` 100 `, а тихо съеденный довод превратил бы замер
// в замер другой величины. Сам движок к мусору в переменной снисходителен (остаётся его умолчание),
// но у пробы правило противоположное — см. проверку `--only` выше.
const graceArg = arg("grace")
if (graceArg !== undefined && !/^\d+$/.test(graceArg)) {
  throw new Error(`--grace должен быть целым неотрицательным числом мс, получено «${graceArg}». ${USAGE}`)
}
const graceMs = graceArg === undefined ? 0 : Number(graceArg)
// ЭТОГО ХВАТАЕТ ТОЛЬКО ПОЛОВИНЕ ПРОБЫ — той, что поднимает сырой движок `startEngine` через
// асинхронный `spawn` из node:child_process: он читает `process.env` в момент вызова (измерено —
// см. шапку). Половине над приложением переменную кладёт тройник `installSpawnTap`, потому что
// `Bun.spawn` без опции `env` пользуется снимком окружения на старте процесса. Ставится всегда,
// включая 0: явный ноль защищает от переменной, оставшейся в окружении оболочки от прошлого
// прогона.
process.env.GNAURAL_START_CANCEL_GRACE_MS = String(graceMs)

const FIXTURE = resolve(import.meta.dir, "../examples/circle/circle.gnaural")
/** Метка строки отчёта несёт и ширину паузы: таблицы с разным N не имеют права слиться. */
const EXE_TAG = `${basename(exe)}[g${graceMs}]`

/**
 * ESR1.2: движок ОБЯЗАН подтвердить принятую ширину паузы полем `server_ready.startCancelGraceMs`.
 * Расхождение — не «полоса не сдвинулась», а испорченный замер, и он обязан кончиться исключением.
 */
const assertGraceAccepted = (aReady: Record<string, unknown> | undefined, aWhere: string): void => {
  if (aReady === undefined) throw new Error(`нет server_ready (${aWhere}) — подтверждать нечем`)
  const seen = aReady.startCancelGraceMs
  if (seen === graceMs) return
  throw new Error(
    `движок объявил startCancelGraceMs=${JSON.stringify(seen)}, а заказано ${graceMs} (${aWhere}). ` +
      (seen === undefined
        ? "Поля нет вовсе — движок СТАРЕЕ ESR1.2: пересоберите его (cli/build_x64.bat)."
        : "Переменная GNAURAL_START_CANCEL_GRACE_MS не дошла до процесса."),
  )
}

/** ESR-D7 (1): допуск, в пределах которого пара считается СОСТОЯВШЕЙСЯ. */
const REALIZED_SLACK_MS = 30
/** Предел ожидания исхода — граница ОТКАЗА, а не пауза. */
const WAIT_MS = 15_000
/** Пауза между повторами в режимах над приложением: движок обязан быть заведомо холост. */
const IDLE_BETWEEN_REPS_MS = 1000

/**
 * ФИКСТУРА ДЛЯ РЕЖИМОВ НАД ПРИЛОЖЕНИЕМ — ОДНОРАЗОВАЯ КОПИЯ ВО ВРЕМЕННОМ КАТАЛОГЕ.
 *
 * ЗАЧЕМ КОПИЯ. Ветке `cold` нужно сдвигать mtime, чтобы вынудить `load`. Сдвигать его у
 * ОТСЛЕЖИВАЕМОЙ `examples/circle/circle.gnaural` нельзя: тот же mtime — ключ кэша рендеров у
 * SpectrogramAudioSource и вход `canStartLoadedFileDirectly`, то есть проба гадила бы в живое
 * приложение владельца и в другие замки, держащие эту фикстуру. Побитово вернуть mtime из Node
 * невозможно вовсе — `utimesSync` не принимает bigint, и возврат через `Date` ОБРЕЗАЕТ хвост
 * (измерено: подсунутый ...678901200 нс возвращался как ...678000000, потеря 901 мкс; через
 * дробные секунды — ...678900800, промах 400 нс). Поэтому оригинал не трогается вовсе.
 *
 * ЧТО КОПИРУЕТСЯ — ВЕСЬ КАТАЛОГ, И ЭТО НЕ ПЕРЕСТРАХОВКА. `circle.gnaural` НЕ самодостаточен:
 * в нём `<entry type="preparse" generator="circle.exe">`, и движок при `load` РЕАЛЬНО ЗАПУСКАЕТ
 * соседний exe (`GnauralSchedule.pas`: `resolvePreparseGeneratorPath` разрешает относительный путь
 * ТОЛЬКО внутри каталога расписания и швыряет «outside schedule directory» наружу, дальше
 * `FileExists` → «Preparse generator not found», дальше `runExternalCommand`). Копия одного лишь
 * .gnaural дала бы отказ на `load`, а не замер. Сам генератор самодостаточен: `circle.pas`
 * ИГНОРИРУЕТ `--gnaural_file` и `--line_no` и ничего с диска не читает — только атрибуты записи и
 * XML в stdout. Каталог копируется целиком, чтобы завтрашний сосед фикстуры не потребовал правки
 * этого списка.
 *
 * Корни для `start()` — только этот временный каталог: ПУСТОЙ список означал бы ЗАПРЕТ ВСЕГО
 * (`audio-file-utils.ts`, AR2.1), а не «всё можно».
 */
interface ProbeFixture {
  readonly path: string
  readonly roots: readonly string[]
  /** Сдвинуть mtime КОПИИ — так `canStartLoadedFileDirectly` перестаёт выполняться. */
  readonly touch: () => void
  readonly remove: () => void
}

const makeProbeFixture = (): ProbeFixture => {
  const dir = mkdtempSync(join(tmpdir(), "mw-probe-"))
  cpSync(dirname(FIXTURE), dir, { recursive: true })
  const path = join(dir, basename(FIXTURE))
  return {
    path,
    roots: [dir],
    touch: () => {
      const now = new Date()
      utimesSync(path, now, now)
    },
    remove: () => { rmSync(dir, { recursive: true, force: true }) },
  }
}

const sleep = (aMs: number): Promise<void> => new Promise((r) => setTimeout(r, aMs))
const sleepUntil = (aAtMs: number): Promise<void> => sleep(Math.max(0, aAtMs - performance.now()))
const round1 = (aValue: number): string => (Math.round(aValue * 10) / 10).toFixed(1)

const waitUntil = async (aPredicate: () => boolean, aWhat: string, aMs = WAIT_MS): Promise<void> => {
  const deadline = Date.now() + aMs
  for (;;) {
    if (aPredicate()) return
    if (Date.now() >= deadline) throw new Error(`не дождались за ${aMs} мс: ${aWhat}`)
    await sleep(5)
  }
}

/** Ранговый перцентиль (nearest-rank): p90 из 50 — 45-е значение по возрастанию. */
const percentile = (aValues: readonly number[], aP: number): number => {
  const sorted = [...aValues].sort((a, b) => a - b)
  if (sorted.length === 0) return Number.NaN
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(aP * sorted.length) - 1))
  return sorted[index]!
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// ЧАСТЬ 1 — СЫРОЙ ДВИЖОК (режимы idle / load / ack). Здесь приложения нет вовсе: строки пишутся в
// stdin напрямую, поэтому меряется полоса САМОГО ДВИЖКА.
// ─────────────────────────────────────────────────────────────────────────────────────────────

interface EngineRecord {
  readonly at: number
  readonly json: Record<string, unknown>
}

interface Engine {
  /** Пишет строку и возвращает `performance.now()` момента записи — от него и меряется задержка. */
  write: (t: string) => number
  records: () => readonly EngineRecord[]
  count: (aPred: (j: Record<string, unknown>) => boolean) => number
  waitFor: (aPred: () => boolean, aMs?: number) => Promise<boolean>
  kill: () => void
}

function startEngine(): Engine {
  // cwd ОБЯЗАН быть каталогом exe: рядом лежат portaudio/sndfile — запуск из чужого каталога валит
  // и контроль тоже (T-70, notes).
  const child: ChildProcessWithoutNullStreams = spawn(exe, ["--server"], { cwd: dirname(exe), stdio: ["pipe", "pipe", "pipe"] })
  const records: EngineRecord[] = []
  let buf = ""
  child.stdout.on("data", (c: Buffer) => {
    const at = performance.now()
    buf += c.toString("utf8")
    const parts = buf.split("\n")
    buf = parts.pop() ?? ""
    for (const p of parts) {
      try {
        const j: unknown = JSON.parse(p)
        if (j !== null && typeof j === "object") records.push({ at, json: j as Record<string, unknown> })
      } catch { /* not json */ }
    }
  })
  child.stderr.on("data", () => undefined)
  return {
    write: (t) => {
      const at = performance.now()
      child.stdin.write(t)
      return at
    },
    records: () => records,
    count: (pred) => records.filter((r) => pred(r.json)).length,
    waitFor: async (pred, ms = 10_000) => {
      const deadline = Date.now() + ms
      while (Date.now() < deadline) { if (pred()) return true; await sleep(10) }
      return pred()
    },
    kill: () => { child.kill() },
  }
}

const isAck = (cmd: string) => (j: Record<string, unknown>) => j.event === "stdio_ack" && j.cmd === cmd
const isEvent = (ev: string) => (j: Record<string, unknown>) => j.event === ev

/** Дождаться server_ready сырого движка и проверить принятую им ширину паузы (ESR1.2). */
const awaitServerReady = async (aEngine: Engine, aWhere: string): Promise<void> => {
  await aEngine.waitFor(() => aEngine.count(isEvent("server_ready")) > 0)
  assertGraceAccepted(aEngine.records().find((r) => isEvent("server_ready")(r.json))?.json, aWhere)
}

interface TrialResult {
  /** Старт отменён (устройство не открылось). */
  readonly cancelled: boolean
  /** ФАКТИЧЕСКИЙ промежуток между двумя записями — по нему пара признаётся состоявшейся. */
  readonly actualGapMs: number
}

/** Одна пара start/stop на СЫРОМ движке. */
async function trial(aEngine: Engine, aGapMs: number, aIdleBeforeMs: number): Promise<TrialResult> {
  const starts0 = aEngine.count(isAck("start"))
  const cancelled0 = aEngine.count(isEvent("start_cancelled"))
  const stops0 = aEngine.count(isAck("stop"))
  if (aIdleBeforeMs > 0) await sleep(aIdleBeforeMs)
  const tStart = aEngine.write(JSON.stringify({ cmd: "start" }) + "\n")
  await sleepUntil(tStart + aGapMs)
  const tStop = aEngine.write(JSON.stringify({ cmd: "stop" }) + "\n")
  if (!(await aEngine.waitFor(() => aEngine.count(isAck("stop")) > stops0))) throw new Error("нет ack на stop")
  const cancelled = aEngine.count(isEvent("start_cancelled")) > cancelled0
  const started = aEngine.count(isAck("start")) > starts0
  if (cancelled === started) throw new Error(`странный исход: cancelled=${cancelled} started=${started}`)
  // дать устройству закрыться и движку успокоиться перед следующей парой
  await sleep(300)
  return { cancelled, actualGapMs: tStop - tStart }
}

interface BandResult {
  readonly cancelled: number
  readonly realized: number
  readonly total: number
}

/** ESR-D7 (1): в знаменатель идут только СОСТОЯВШИЕСЯ пары, отмены считаются среди них же. */
function tally(aTrials: readonly TrialResult[], aGapMs: number): BandResult {
  const realized = aTrials.filter((t) => t.actualGapMs <= aGapMs + REALIZED_SLACK_MS)
  return { cancelled: realized.filter((t) => t.cancelled).length, realized: realized.length, total: aTrials.length }
}

async function measureIdle(aGap: number, aN: number): Promise<BandResult> {
  const e = startEngine()
  try {
    await awaitServerReady(e, "режим idle")
    e.write(JSON.stringify({ cmd: "load", file: FIXTURE }) + "\n")
    await e.waitFor(() => e.count(isAck("load")) > 0)
    await sleep(1500) // движок давно холост
    const trials: TrialResult[] = []
    for (let i = 0; i < aN; i += 1) trials.push(await trial(e, aGap, 400 + Math.round(Math.random() * 100)))
    return tally(trials, aGap)
  } finally { e.kill() }
}

async function measureLoadPath(aGap: number, aN: number): Promise<BandResult> {
  const trials: TrialResult[] = []
  for (let i = 0; i < aN; i += 1) {
    const e = startEngine()
    try {
      await awaitServerReady(e, "режим load")
      e.write(JSON.stringify({ cmd: "load", file: FIXTURE }) + "\n")
      await e.waitFor(() => e.count(isAck("load")) > 0)
      // путь 2Б: start сразу по ack на load, stop через g
      trials.push(await trial(e, aGap, 0))
    } finally { e.kill() }
  }
  return tally(trials, aGap)
}

/**
 * ЗАДЕРЖКА ACK — форма будущего замка ESR-D7 (3). Движок загружен, но устройство НЕ открыто, поэтому
 * прогресса нет и он ничем не занят; команда `nope` неизвестна и отвечается сразу
 * (`makeGnauralAck('unknown', False, …)`), не трогая ни расписание, ни звук.
 */
async function measureAckLatency(aN: number): Promise<number[]> {
  const e = startEngine()
  try {
    await awaitServerReady(e, "режим ack")
    e.write(JSON.stringify({ cmd: "load", file: FIXTURE }) + "\n")
    await e.waitFor(() => e.count(isAck("load")) > 0)
    const latencies: number[] = []
    for (let i = 0; i < aN; i += 1) {
      // СЛУЧАЙНАЯ пауза: с постоянным шагом фаза посылки залипает относительно 100-мс сна движка, и
      // измеренная задержка перестаёт быть выборкой из полосы 0..100 (ESC3.1 это уже видел).
      await sleep(400 + Math.round(Math.random() * 100))
      const done = e.count(isAck("unknown"))
      const tWrite = e.write(JSON.stringify({ cmd: "nope" }) + "\n")
      if (!(await e.waitFor(() => e.count(isAck("unknown")) > done, 5000))) {
        throw new Error(`нет ack на неизвестную команду (повтор ${i + 1})`)
      }
      const ack = e.records().filter((r) => isAck("unknown")(r.json))[done]!
      latencies.push(ack.at - tWrite)
    }
    return latencies
  } finally { e.kill() }
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// ЧАСТЬ 2 — ЧЕРЕЗ ПРИЛОЖЕНИЕ (режимы app / first). Настоящая `GnauralPlaybackSession`, настоящий
// движок; подменён РОВНО ОДИН шов — `Bun.spawn`, и то лишь тройником, который ничего не искажает.
// ─────────────────────────────────────────────────────────────────────────────────────────────

interface TapLine {
  readonly at: number
  readonly event: string
  readonly cmd: string
  readonly ok: boolean | null
  readonly raw: string
}

interface TapCommand {
  readonly at: number
  readonly cmd: string
}

interface SpawnTap {
  /** Сырые строки stdout движка с метками времени — ЕДИНСТВЕННЫЙ судья про звук. */
  readonly out: () => readonly TapLine[]
  /** Всё, что СЕССИЯ фактически записала в stdin: этим проверяется ветка старта. */
  readonly sent: () => readonly TapCommand[]
  /** ESR1.2: каждый увиденный server_ready обязан подтвердить заказанную ширину паузы. */
  readonly assertGrace: (aWhere: string) => void
  readonly killAll: () => void
  readonly restore: () => void
}

const installSpawnTap = (): SpawnTap => {
  const originalSpawn = Bun.spawn
  const out: TapLine[] = []
  const sent: TapCommand[] = []
  const ready: Record<string, unknown>[] = []
  const children: { kill: (aCode?: number) => void }[] = []

  const readRaw = async (aStream: ReadableStream<Uint8Array>): Promise<void> => {
    const decoder = new TextDecoder()
    let tail = ""
    for await (const chunk of aStream) {
      // ЧЕСТНО ПРО ТОЧНОСТЬ: метка — момент прихода КУСКА, поэтому строки, пришедшие одним куском,
      // получают одну метку. Для величин, которые здесь меряются (сотни мс), это шум, но «остаток
      // звука 0 мс» у сыгравшей пары надо читать как «ack start и ack stop приехали одним куском»,
      // а не как «звука не было»: про звук судит наличие ack start ok:true, а не разность.
      const at = performance.now()
      tail += decoder.decode(chunk, { stream: true })
      for (;;) {
        const endIndex = tail.indexOf("\n")
        if (endIndex < 0) break
        const raw = tail.slice(0, endIndex).replace(/\r$/, "").trim()
        tail = tail.slice(endIndex + 1)
        if (raw === "") continue
        let json: Record<string, unknown> | null = null
        try {
          const value: unknown = JSON.parse(raw)
          if (value !== null && typeof value === "object") json = value as Record<string, unknown>
        } catch { /* not json */ }
        // ESR1.2: server_ready несёт ПРИНЯТУЮ движком ширину паузы. Кладём разобранный объект
        // целиком — по полю `raw` ниже судить нельзя, оно урезается до 120 символов.
        if (json !== null && json.event === "server_ready") ready.push(json)
        out.push({
          at,
          event: typeof json?.event === "string" ? json.event : "",
          cmd: typeof json?.cmd === "string" ? json.cmd : "",
          ok: typeof json?.ok === "boolean" ? json.ok : null,
          // Событие `loaded` несёт всё расписание (десятки КБ) — в памяти пробы оно ни к чему.
          raw: raw.length > 120 ? `${raw.slice(0, 120)}…` : raw,
        })
      }
    }
  }

  type RealChild = {
    stdout: ReadableStream<Uint8Array>
    stderr: ReadableStream<Uint8Array>
    stdin: { write: (aChunk: Uint8Array) => number }
    exitCode: number | null
    exited: Promise<number>
    kill: (aCode?: number) => void
    pid: number
  }

  /**
   * ESR1.2: подложить движку GNAURAL_START_CANCEL_GRACE_MS. `Bun.spawn` без опции `env` отдаёт
   * ребёнку окружение, СНЯТОЕ ПРИ СТАРТЕ процесса пробы, а не текущий `process.env` (измерение — в
   * шапке файла), поэтому одного присваивания в `process.env` этой половине пробы мало: движок
   * молча брал своё умолчание 0, а таблица `app`/`first` выглядела как «полоса не сдвинулась».
   * Правится ЗДЕСЬ, в тройнике, а не в `gnaural-session.ts`: продуктовый код не меняется ни на
   * строку, и в бою движок по-прежнему наследует окружение приложения как есть.
   *
   * Существующий `env` РАСШИРЯЕТСЯ, а не затирается: сегодня сессия его не задаёт, но затирание
   * стало бы молчаливой подменой окружения, если завтра задаст. Формы вызова у `Bun.spawn` две —
   * `(cmd[], options?)` и `({cmd, …})`; сессия зовёт первую, но пропустить вторую значило бы
   * оставить ровно тот же незаметный отказ, который здесь и чинится.
   */
  const withGraceEnv = (aArgs: readonly unknown[]): unknown[] => {
    const index = Array.isArray(aArgs[0]) ? 1 : 0
    const options = aArgs[index]
    const base: Record<string, unknown> =
      typeof options === "object" && options !== null ? { ...(options as Record<string, unknown>) } : {}
    const env: Record<string, unknown> =
      typeof base.env === "object" && base.env !== null
        ? (base.env as Record<string, unknown>)
        : (process.env as unknown as Record<string, unknown>)
    const patched = [...aArgs]
    patched[index] = { ...base, env: { ...env, GNAURAL_START_CANCEL_GRACE_MS: String(graceMs) } }
    return patched
  }

  const tapSpawn = (...aArgs: unknown[]): unknown => {
    const real = (originalSpawn as unknown as (...a: unknown[]) => RealChild)(...withGraceEnv(aArgs))
    children.push(real)
    // Половина stdout уходит сессии НЕТРОНУТОЙ, вторую читаем сами. Обе половины обязаны
    // вычитываться, иначе tee копит буфер.
    const [mine, theirs] = real.stdout.tee()
    void readRaw(mine).catch(() => undefined)
    const decoder = new TextDecoder()
    // Возвращается ОБЁРТКА, а не правленый Subprocess: `exitCode` там — геттер, присвоить его
    // нельзя. Сессия пользуется ровно этими полями (`gnaural-session.ts`: exitCode, exited, kill,
    // stdin.write, stdout, stderr) — они и продублированы.
    return {
      get exitCode(): number | null { return real.exitCode },
      get exited(): Promise<number> { return real.exited },
      get pid(): number { return real.pid },
      kill: (aCode?: number): void => { real.kill(aCode) },
      stdin: {
        write: (aChunk: Uint8Array): number => {
          const at = performance.now()
          for (const line of decoder.decode(aChunk).split("\n")) {
            const trimmed = line.trim()
            if (trimmed === "") continue
            let cmd = "?"
            try { cmd = String((JSON.parse(trimmed) as { cmd?: unknown }).cmd) } catch { /* not json */ }
            sent.push({ at, cmd })
          }
          return real.stdin.write(aChunk)
        },
        flush: (): unknown => (real.stdin as unknown as { flush?: () => unknown }).flush?.(),
        end: (): unknown => (real.stdin as unknown as { end?: () => unknown }).end?.(),
      },
      stdout: theirs,
      stderr: real.stderr,
    }
  }

  Bun.spawn = tapSpawn as unknown as typeof Bun.spawn
  return {
    out: () => out,
    sent: () => sent,
    assertGrace: (aWhere) => {
      if (ready.length === 0) throw new Error(`нет server_ready в сыром stdout движка (${aWhere})`)
      for (const r of ready) assertGraceAccepted(r, aWhere)
    },
    killAll: () => { for (const child of children) { try { child.kill() } catch { /* уже мёртв */ } } },
    restore: () => { Bun.spawn = originalSpawn },
  }
}

interface AppSession {
  readonly session: GnauralSession
  readonly transport: () => string
  readonly dispose: () => Promise<void>
}

const openSession = (): AppSession => {
  let transport = "idle"
  const session = createGnauralSession(import.meta.dir, {
    onEvent: (aEvent: AudioServerEvent) => {
      if (aEvent.type === "audio_status") transport = aEvent.transportState
    },
  })
  return { session, transport: () => transport, dispose: async () => { await session.dispose() } }
}

type AppOutcome = "played" | "engine-cancel" | "ts-cancel"

interface AppTrial {
  readonly outcome: AppOutcome
  /** Остаток звука: t(ack stop) − t(ack start ok:true). 0 у отменённых. */
  readonly residueMs: number
  /** Фактический промежуток между щелчками. */
  readonly actualGapMs: number
  /** Уходил ли `load` — ложь означает, что сработала быстрая ветка. */
  readonly sentLoad: boolean
}

/** Один «щелчок Пуск → щелчок Стоп» через приложение; исход берётся из СЫРОГО stdout движка. */
async function appTrial(aApp: AppSession, aTap: SpawnTap, aFixture: ProbeFixture, aGapMs: number): Promise<AppTrial> {
  const outMark = aTap.out().length
  const sentMark = aTap.sent().length
  const since = (): readonly TapLine[] => aTap.out().slice(outMark)

  const tStart = performance.now()
  void aApp.session.start(aFixture.path, aFixture.roots).catch(() => undefined)
  await sleepUntil(tStart + aGapMs)
  const tStop = performance.now()
  aApp.session.stop()

  const ackStop = (): TapLine | undefined => since().find((l) => l.event === "stdio_ack" && l.cmd === "stop")
  await waitUntil(() => ackStop() !== undefined, "ack на stop в сыром stdout движка")
  const ackStart = since().find((l) => l.event === "stdio_ack" && l.cmd === "start" && l.ok === true)
  const cancelled = since().find((l) => l.event === "start_cancelled")
  const progress = since().filter((l) => l.event === "playback_progress").length
  const sentSince = aTap.sent().slice(sentMark)

  let outcome: AppOutcome
  let residueMs = 0
  if (ackStart !== undefined) {
    outcome = "played"
    residueMs = ackStop()!.at - ackStart.at
  } else if (cancelled !== undefined) {
    outcome = "engine-cancel"
  } else {
    // Стоп успел РАНЬШЕ, чем сессия отправила `start` (охранник в handleAck на ack про `load`).
    outcome = "ts-cancel"
    if (sentSince.some((c) => c.cmd === "start")) {
      throw new Error(`противоречие: start ушёл движку, но нет ни ack, ни start_cancelled: ${since().map((l) => l.raw).join(" | ")}`)
    }
  }
  // Самопроверка пробы: отменённый старт не может дать прогресса — иначе исход определён неверно.
  if (outcome !== "played" && progress > 0) {
    throw new Error(`исход ${outcome}, но в сыром stdout ${progress} playback_progress — классификация неверна`)
  }

  await waitUntil(() => aApp.transport() === "idle", "сессия вернулась в idle после стопа")
  return {
    outcome,
    residueMs,
    actualGapMs: tStop - tStart,
    sentLoad: sentSince.some((c) => c.cmd === "load"),
  }
}

/**
 * Довести сессию до состояния «процесс жив, файл загружен, движок холост» — общая предпосылка ОБЕИХ
 * веток в живом процессе: `fast` идёт по ней как есть, `cold` дополнительно сдвигает mtime перед
 * каждым щелчком. Прогрев не входит ни в один замер: его строки остаются левее метки повтора.
 */
async function primeLiveEngine(aApp: AppSession, aTap: SpawnTap, aFixture: ProbeFixture): Promise<void> {
  const outMark = aTap.out().length
  const since = (): readonly TapLine[] => aTap.out().slice(outMark)
  void aApp.session.start(aFixture.path, aFixture.roots).catch(() => undefined)
  await waitUntil(
    () => since().some((l) => l.event === "stdio_ack" && l.cmd === "start" && l.ok === true),
    "прогрев живого движка: движок подтвердил start",
  )
  aApp.session.stop()
  await waitUntil(() => aApp.transport() === "idle", "прогрев живого движка: сессия вернулась в idle")
  // ESR1.2: движок этой сессии поднят — проверяем принятую ширину паузы как можно раньше, до
  // первого замера, чтобы испорченный прогон не шёл до конца.
  aTap.assertGrace("прогрев живого движка")
  await sleep(IDLE_BETWEEN_REPS_MS)
}

/** Ветка обязана быть ТОЙ, которую заказали: контроль по записям в stdin, а не по намерению. */
const assertBranch = (aBranch: string, aSentLoad: boolean): void => {
  if (aBranch === "fast" && aSentLoad) {
    throw new Error("ветка fast не сработала: сессия послала load повторно")
  }
  if (aBranch !== "fast" && !aSentLoad) {
    throw new Error(
      `ветка ${aBranch} не сработала: load не уходил` +
        (aBranch === "cold" ? " — сдвиг mtime фикстуры не подействовал" : ""),
    )
  }
}

interface AppBand {
  readonly gapMs: number
  readonly branch: string
  readonly trials: readonly AppTrial[]
}

async function measureAppBand(aBranch: string, aGapMs: number, aN: number): Promise<AppBand> {
  const tap = installSpawnTap()
  const fixture = makeProbeFixture()
  const trials: AppTrial[] = []
  let app: AppSession | null = null
  try {
    if (aBranch === "spawn") {
      // Новая сессия на каждый повтор: в цену щелчка входит и порождение процесса.
      for (let i = 0; i < aN; i += 1) {
        app = openSession()
        const result = await appTrial(app, tap, fixture, aGapMs)
        assertBranch(aBranch, result.sentLoad)
        tap.assertGrace(`app ${aBranch}`)
        trials.push(result)
        await app.dispose()
        app = null
        await sleep(IDLE_BETWEEN_REPS_MS)
      }
    } else {
      // ЖИВОЙ процесс на весь промежуток — и для `fast`, и для `cold`. Разница ровно в одной
      // строке: `cold` сдвигает mtime фикстуры, чем вынуждает сессию послать `load` заново.
      app = openSession()
      await primeLiveEngine(app, tap, fixture)
      for (let i = 0; i < aN; i += 1) {
        if (aBranch === "cold") fixture.touch()
        const result = await appTrial(app, tap, fixture, aGapMs)
        assertBranch(aBranch, result.sentLoad)
        trials.push(result)
        await sleep(IDLE_BETWEEN_REPS_MS)
      }
    }
    return { gapMs: aGapMs, branch: aBranch, trials }
  } finally {
    if (app !== null) await app.dispose().catch(() => undefined)
    tap.restore()
    tap.killAll()
    fixture.remove()
  }
}

/** ЦЕНА (ESR-D9): щелчок → первый `playback_progress` в СЫРОМ stdout движка. */
async function measureFirstProgress(aBranch: string, aN: number): Promise<number[]> {
  const tap = installSpawnTap()
  const fixture = makeProbeFixture()
  const values: number[] = []
  let app: AppSession | null = null
  try {
    if (aBranch !== "spawn") {
      app = openSession()
      await primeLiveEngine(app, tap, fixture)
    }
    for (let i = 0; i < aN; i += 1) {
      if (aBranch === "spawn") app = openSession()
      if (aBranch === "cold") fixture.touch()
      const live = app!
      const outMark = tap.out().length
      const sentMark = tap.sent().length
      const since = (): readonly TapLine[] => tap.out().slice(outMark)
      const tClick = performance.now()
      void live.session.start(fixture.path, fixture.roots).catch(() => undefined)
      await waitUntil(() => since().some((l) => l.event === "playback_progress"), "первый playback_progress")
      const first = since().find((l) => l.event === "playback_progress")!
      assertBranch(aBranch, tap.sent().slice(sentMark).some((c) => c.cmd === "load"))
      tap.assertGrace(`first ${aBranch}`)
      values.push(first.at - tClick)
      live.session.stop()
      await waitUntil(() => live.transport() === "idle", "сессия вернулась в idle после стопа")
      if (aBranch === "spawn") { await live.dispose(); app = null }
      await sleep(IDLE_BETWEEN_REPS_MS)
    }
    return values
  } finally {
    if (app !== null) await app.dispose().catch(() => undefined)
    tap.restore()
    tap.killAll()
    fixture.remove()
  }
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// ВЫВОД — компактная таблица, пригодная для вставки в evidence. Каждая строка помечена exe.
// ─────────────────────────────────────────────────────────────────────────────────────────────

const row = (aText: string): void => { console.log(`${EXE_TAG.padEnd(28)} ${aText}`) }

console.log(`exe: ${exe}`)
console.log(`режимы: ${[...only].join(",")}; фикстура: ${FIXTURE}`)
console.log(`явная пауза отмены (ESR1.2): --grace=${graceMs} мс → GNAURAL_START_CANCEL_GRACE_MS`)
if (only.has("app") || only.has("first")) {
  // Число из этих режимов ложится в evidence — пусть в шапке прогона стоит, на ЧЁМ оно получено.
  console.log("режимы app/first работают на одноразовой копии каталога фикстуры (оригинал не трогается)")
}

if (only.has("ack")) {
  const n = reps(50)
  const latencies = await measureAckLatency(n)
  row(
    `ack        n=${String(n).padStart(3)}  p50=${round1(percentile(latencies, 0.5))}  ` +
      `p90=${round1(percentile(latencies, 0.9))}  min=${round1(Math.min(...latencies))}  ` +
      `max=${round1(Math.max(...latencies))} мс`,
  )
}

if (only.has("idle")) {
  const n = reps(20)
  for (const gap of idleGaps) {
    const r = await measureIdle(gap, n)
    row(`idle  gap ${String(gap).padStart(3)} мс: отменено ${r.cancelled}/${r.realized} (состоялось ${r.realized} из ${r.total})`)
  }
}

if (only.has("load")) {
  const n = reps(5)
  for (const gap of loadGaps) {
    const r = await measureLoadPath(gap, n)
    row(`load  gap ${String(gap).padStart(3)} мс: отменено ${r.cancelled}/${r.realized} (состоялось ${r.realized} из ${r.total})`)
  }
}

if (only.has("app")) {
  const n = reps(5)
  for (const branch of branches) {
    for (const gap of appGaps) {
      const band = await measureAppBand(branch, gap, n)
      const realized = band.trials.filter((t) => t.actualGapMs <= gap + REALIZED_SLACK_MS)
      const engineCancels = realized.filter((t) => t.outcome === "engine-cancel").length
      const tsCancels = realized.filter((t) => t.outcome === "ts-cancel").length
      const played = realized.filter((t) => t.outcome === "played")
      const residue = played.length === 0
        ? "звука не было"
        : `остаток ${round1(Math.min(...played.map((t) => t.residueMs)))}..${round1(Math.max(...played.map((t) => t.residueMs)))} мс у ${played.length}`
      row(
        `app ${branch.padEnd(5)} gap ${String(gap).padStart(3)} мс: отменено ${engineCancels + tsCancels}/${realized.length} ` +
          `(движком ${engineCancels}, в TS ${tsCancels}; состоялось ${realized.length} из ${band.trials.length}); ${residue}`,
      )
    }
  }
}

if (only.has("first")) {
  const n = reps(10)
  for (const branch of branches) {
    const values = await measureFirstProgress(branch, n)
    row(
      `first ${branch.padEnd(5)} n=${String(n).padStart(3)}  медиана=${round1(percentile(values, 0.5))}  ` +
        `min=${round1(Math.min(...values))}  max=${round1(Math.max(...values))} мс`,
    )
  }
}
