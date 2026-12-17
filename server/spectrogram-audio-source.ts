import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm, stat, unlink, writeFile } from "node:fs/promises"
import { createHash, randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"

import { gnauralAudibleFingerprint } from "./gnaural-audible-scope"
import { fallbackDurationArgs, fallbackDurationDiscriminator } from "./gnaural-fallback-duration"
import { writeScheduleWorkCopy, type ScheduleTempDirFn } from "./gnaural-schedule-refs"
import { resolveGnauralExecutablePath } from "./gnaural-path"
import { applyVoiceMuteMap, muteNonSoloVoices } from "./gnaural-solo-render"
import { spliceWavFromRecipe, type WavSpliceRecipe } from "./wav-splice"
import { projectIdentityKey } from "./project-store"
import {
  RenderAbortedError,
  RenderWithdrawnError,
  parseRenderStats,
  readRenderStdout,
  sourceRevision,
  type FileDemandState,
  type RenderDemand,
  type RenderDemandControl,
  type RenderPass,
  type RenderProgress,
  type RenderRequest,
  type RenderStats,
} from "./render-pass"
import type { AudioFileKind } from "./protocol"

/**
 * Audio source resolution for the spectrogram bridge (Spectrogram UI plan, U1.2).
 *
 * The SpectrumCore worker decodes WAV + flac/ogg/mp3/opus natively (worker
 * audio-formats plan), so audio files pass through untouched. Only `.gnaural`
 * (a schedule, not an audio file) is rendered to a temp WAV via the Gnaural exe
 * (the same `<exe> <input> -o <out>` pipeline the audio session uses).
 *
 * Renders are cached + refcounted by (kind, path, mtime): concurrent opens of the
 * same source share one render, and the temp WAV is removed only when the last
 * holder releases — kept for the analysis lifetime because the worker may re-read
 * the source WAV (e.g. mdct-edit-preview), so callers release on close-analysis.
 */

/**
 * new-project NP2.5 (NP-D20): `aExtraArgs` — дополнительные аргументы КОМАНДНОЙ СТРОКИ движка,
 * дописываемые после `-o <out>` (сегодня это ровно `--fallback-duration <сек>`). Они идут ЧЕРЕЗ
 * сигнатуру, а не прячутся внутри реализации по умолчанию, потому что подставляет их хост:
 * длительность — из клиентских Настроек (NP-D16), которых этот репозиторий не знает, а тестам
 * нужно видеть, с каким именно argv рендер был вызван.
 */
export type GnauralRenderFn = (
  aInputPath: string,
  aOutputWavPath: string,
  aExtraArgs: readonly string[],
  aHooks?: RenderSpawnHooks,
) => Promise<void>

/**
 * ET4.3 (ET-D8): рендер сообщает единому пропуску PID порождённого процесса — приоритет (idle у фоновой и
 * брошенной вкладки) и обрыв брошенного целятся именно в него. Подставные рендеры тестов крючок не зовут.
 */
export interface RenderSpawnHooks {
  readonly onSpawn?: (aPid: number) => void
  /** engine-pcm-memory EPM2.1 (EPM-D6): итоговая строка процесса рендера (пик памяти, счёт PCM-голосов). */
  readonly onStats?: (aStats: RenderStats) => void
  /** score-levels-wait SLW1.4 (SLW-D7, D9): строка stdout процесса по мере прихода — пульс движка в задание пропуска. */
  readonly onStdoutLine?: (aLine: string) => void
}
/** IR8.2: null = this schedule does not support ranged rendering; otherwise the ACTUAL window used.
 *  zero-anchor-chunks ZAC-D7: `aHooks.onSpawn` — PID процесса куска для единого пропуска (приоритет, обрыв),
 *  как у полного рендера (RenderSpawnHooks). */
export type GnauralRangeRenderFn = (
  aInputPath: string,
  aOutputWavPath: string,
  aStartSec: number,
  aEndSec: number,
  aExtraArgs: readonly string[],
  aHooks?: RenderSpawnHooks,
) => Promise<{ readonly firstFrame: number; readonly frameCount: number } | null>
export type StatFileFn = (aPath: string) => Promise<{ readonly mtimeMs: number }>

/**
 * wave-spectrum-cache WC1.2/WC1.3 (WC-D2/WC-D4): an injectable PERSISTENT (disk) render cache. Given
 * the source identity — path (provenance), content fingerprint (sha1 of the .gnaural, so a touch /
 * no-op re-save reuses the render) and a discriminator (solo set) — plus a `render` closure that
 * produces the WAV on a cache miss, it returns a WAV path OWNED BY THE CACHE. The audio source must
 * NOT delete that path (unlike its own mkdtemp renders). When no wavCache is injected, the audio
 * source falls back to its ephemeral per-open render (unchanged behavior, e.g. in tests).
 */
export type SpectrogramWavCacheFn = (aRequest: {
  readonly sourcePath: string
  readonly fingerprint: string
  readonly discriminator: string
  readonly render: (aOutWavPath: string, aHooks?: RenderSpawnHooks) => Promise<void>
  /** ET4.3 (ET-D8): чей это спрос на рендер (вкладка сокета); нет — проигрыватель, живой спрос. */
  readonly demand?: RenderDemand
  /** SRD-D3/D4 (F-0130): отзыв этого ожидания — открытие отменено клиентом (`RenderRequest.signal` пропуска). */
  readonly signal?: AbortSignal
  /** SLW-D9: предикат живого зрителя этого ожидания (`RenderRequest.viewer`); нет — не зритель. */
  readonly viewer?: () => boolean
  /** SLW-D11: ход рендера этому ожиданию (`RenderRequest.onProgress`). */
  readonly onProgress?: (aProgress: RenderProgress) => void
  /** SLW-D15: набор голосов для диалога и следа: `mix` или `solo:<id,…>`. */
  readonly set?: string
}) => Promise<string>

export interface SpectrogramAudioSourceOptions {
  readonly gnauralExePath?: string
  readonly gnauralCwd?: string
  readonly tempRoot?: string
  /** Injectable render (tests); defaults to spawning the Gnaural exe. */
  readonly renderGnaural?: GnauralRenderFn
  /** IR8.2: ranged renderer; defaults to spawning Gnaural.exe with --range. */
  readonly renderGnauralRange?: GnauralRangeRenderFn
  /** Injectable stat (tests); defaults to node:fs/promises stat. */
  readonly statFile?: StatFileFn
  /** Persistent disk render cache (wave-spectrum-cache); when absent, renders are ephemeral. */
  readonly wavCache?: SpectrogramWavCacheFn
  /**
   * voice-mute-graph-sync VM1.1: the project's per-voice mute state for a source. Injected by the
   * host, because voice mute is PROJECT data (PR2.4, owner req 9) and this repo knows nothing about
   * projects. Absent = no overrides, i.e. the file's own <voice_mute> tags stand (the old behaviour,
   * which is what every test and non-project caller wants).
   */
  readonly projectMuteMap?: (aFilePath: string) => Promise<ReadonlyMap<number, boolean>>
  /**
   * project-temp-files PTF1.2 (owner 2026-08-10: «нужно сделать так чтобы все временные файлы
   * сохранялись в папке проекта»): куда класть рабочую копию расписания для этого исходника.
   * Инъекция хостом по той же причине, что и projectMuteMap — проекты знает MindWaveCore, не этот
   * репозиторий. `null` (и поведение по умолчанию) = копия ложится рядом с исходником, как раньше:
   * рендер не имеет права упасть из-за учёта места (PTF-D1).
   */
  readonly projectTempDir?: (aFilePath: string) => Promise<string | null>
  /**
   * JF8.1: one line per acquire, into the same trail SpectrogramSession writes to (IR7.2). This is
   * the only place that knows WHICH BYTES a picture was made from — the file's mtime and the audible
   * fingerprint at the moment of the render. The owner's «только что сделанное обновление не
   * отображается» is precisely a question about that identity, and it cannot be answered from the
   * client side, where the file is a path and nothing more.
   */
  readonly diag?: (aLine: string) => void
  /**
   * new-project NP2.5 (NP-D20/NP-D16): длительность, которой рендерится расписание БЕЗ собственного
   * конца, — значение флага `--fallback-duration`. Инъекция хостом по той же причине, что
   * projectMuteMap и projectTempDir: число живёт в клиентских Настройках и хранится сервером
   * MindWaveCore, а этот репозиторий ни про Настройки, ни про проекты не знает.
   *
   * ФУНКЦИЯ, а не число: Настройки меняются без перезапуска, а источник спрашивается на каждый
   * рендер — второй копии значения в этом объекте быть не должно. `null` (и поведение по
   * умолчанию) = умолчания не присланы: флаг не подставляется вовсе, и движок на расписании без
   * длительности откажет с явной ошибкой (NP-D19), а не запишет пустой wav.
   */
  readonly fallbackDurationSec?: () => number | null
  /**
   * editor-tabs ET4.3 (ET-D8, SWR-D4): учёт спроса вкладок в едином пропуске. `owner` — ЭТОТ источник
   * (источник один на сокет): спросы и их состояния принадлежат ему, а не файлу вообще — рендер, который
   * ждут два окна, не должен падать от ухода одного. Нет — спрос не учитывается, каждый рендер как у
   * проигрывателя (обычный приоритет), то есть прежнее поведение.
   */
  readonly renderDemand?: { readonly control: RenderDemandControl; readonly owner: string }
  /**
   * zero-anchor-chunks ZAC-D7 (F-0133): единый пропуск рендеров — через него идёт и рендер КУСКА графика
   * (`renderRangeToWav`): ключ — путь куска, спрос — тот же, что у полного рендера этого источника (вкладка
   * сокета на файл), метка куска в следе. Нет — кусок запускает движок напрямую (прежнее поведение: тесты, хосты
   * без пропуска).
   */
  readonly renderPass?: Pick<RenderPass, "renderOnce">
}

/** ET4.3: что `acquire` делает со спросом вкладки на файл. */
export interface SpectrogramAcquireOptions {
  /**
   * Открытие файла, который вкладка показывает СЕЙЧАС: перед рендером спрос вкладки на файл становится
   * «живым» (обычный приоритет; брошенный и фоновый рендер этого файла возвращаются к нему). Нет —
   * состояние спроса не трогается: фоновая достройка и пересбор ничего не «оживляют», иначе освобождённая
   * вкладка вернула бы себе приоритет сама.
   */
  readonly activate?: boolean
  /**
   * solo-render-demand SRD-D4 (F-0130): отзыв спроса ЭТОГО открытия (`spectrogram:cancel-open`). Доходит до
   * единого пропуска (`RenderRequest.signal`): отозванный ждущий выбывает, рендер без ждущих — брошенный; сам
   * `acquire` отвергается `RenderWithdrawnError` и ссылку на запись кэша не берёт.
   */
  readonly signal?: AbortSignal
  /**
   * score-levels-wait SLW-D9: ждёт ли этот вызов результат прямо сейчас — повтор зависшего рендера запускается, только
   * если хоть один ждущий — живой зритель. Нет — зритель, пока `signal` не отозван; нет и `signal` — не зритель
   * (фоновый рендер после заплатки, прогрев).
   */
  readonly viewer?: () => boolean
  /** SLW-D11: ход рендера, если он случится (присоединившийся к идущему получает тот же ход). */
  readonly onProgress?: (aProgress: RenderProgress) => void
}

export interface SpectrogramWavHandle {
  /** A WAV path the worker can open. */
  readonly wavPath: string
  readonly fileKind: AudioFileKind
  /** True when wavPath is a temp render (vs a pass-through source WAV). */
  readonly rendered: boolean
  /**
   * wav-memory-map WMM2.1 (WMM-D4): wavPath is a WAV the program owns — a render (the persistent render
   * cache, an SA2.2 assembly, a temp render), never the user's own file. The session asks the worker to
   * read such a WAV through a memory map (`mapInput`) instead of a private copy of the channel. Absent:
   * false (a pass-through wav/flac, which another program may rewrite or shorten).
   */
  readonly ownedWav?: boolean
  /**
   * Source-file mtime (ms) this handle was resolved for. Part of the render cache key, and
   * surfaced so callers (the session's warm-analysis LRU) can invalidate on edit — for a
   * pass-through wav/flac the wavPath is stable across edits, so mtime is the only signal.
   */
  readonly mtimeMs: number
  /**
   * wave-spectrum-cache WC2.3: a stable identity for the analyzed audio, sent to the worker as
   * `tileContentHash` so the persistent coarse-tile disk cache is content-addressed. For a .gnaural
   * it is sha1(schedule content + solo set) — a touch reuses tiles, an edit or a different solo does
   * not. For a pass-through wav/flac it is sha1(kind + path + mtime).
   */
  readonly contentHash: string
  /**
   * incremental-resynth IR4.1: the exact .gnaural text this render was produced from (solo already
   * applied), for a gnaural source only. The session keeps it so that the NEXT open of the same
   * file can diff the two versions and tell the client which part of the timeline actually moved.
   */
  readonly renderInputXml?: string
  /** Release this acquisition; deletes the temp render when the last holder releases. */
  release(): Promise<void>
}

interface CacheEntry {
  readonly wavPath: string
  readonly tempDir: string | null
  /** WMM2.1: a render the program owns (cache or temp), not the user's file passed through. */
  readonly owned: boolean
  refs: number
}

// GT7.1: for the spectrogram STFT we only need ONE loop. Rendering every loop of a file like
// AndromedaHell (1 s x 4900 loops) would produce an ~868 MB WAV and a 4900 s STFT on the worker.
// So render a temp copy with <loops>1</loops>; if there's no such tag, render as-is.
const GNAURAL_LOOPS_TAG = /<loops>\s*\d+\s*<\/loops>/i

/**
 * The tile disk cache's content address for a gnaural render: the AUDIBLE scope of the render input
 * (IR-D2) plus the solo set. ONE definition, because IR8.2 needs the same value without acquiring —
 * a second copy of this formula would split the cache the moment the two drifted.
 *
 * SA2.2: the fingerprint-first form exists for `createEntry`, which holds the audible fingerprint
 * but not the render input — the assembly-recipe key must be THE SAME value the session computed,
 * so both call sites go through this one formula.
 */
export const gnauralTileContentHashOfFingerprint = (
  aAudibleFingerprint: string,
  aSoloVoiceIds: readonly number[],
  // NP2.5 (NP-D20): кусок ключа от `--fallback-duration` (fallbackDurationDiscriminator) — непустой
  // ТОЛЬКО у расписания без собственного конца, где длительность из Настроек и решает, что именно
  // синтезировано. Пустая строка ничего не добавляет в sha1, поэтому у всех остальных расписаний
  // адрес тайлов остаётся прежним и дисковый кэш переживает эту правку.
  aFallbackDiscriminator = "",
): string =>
  createHash("sha1")
    .update(aAudibleFingerprint)
    .update("|solo:")
    .update([...new Set(aSoloVoiceIds)].sort((a, b) => a - b).join(","))
    .update(aFallbackDiscriminator === "" ? "" : `|${aFallbackDiscriminator}`)
    .digest("hex")

export const gnauralTileContentHash = (
  aRenderInputXml: string,
  aSoloVoiceIds: readonly number[],
  aFallbackDurationSec: number | null = null,
): string =>
  gnauralTileContentHashOfFingerprint(
    gnauralAudibleFingerprint(aRenderInputXml),
    aSoloVoiceIds,
    fallbackDurationDiscriminator(aRenderInputXml, aFallbackDurationSec),
  )

const defaultRenderGnaural =
  (aExePath: string, aCwd: string, aTempDirFor: ScheduleTempDirFn): GnauralRenderFn =>
  async (aInputPath, aOutputWavPath, aExtraArgs, aHooks) => {
    const original = await readFile(aInputPath, "utf8")
    const singleLoop = original.replace(GNAURAL_LOOPS_TAG, "<loops>1</loops>")
    let renderInputPath = aInputPath
    let tempInputPath: string | null = null
    if (singleLoop !== original) {
      tempInputPath = await writeScheduleWorkCopy(aInputPath, singleLoop, "sl", aTempDirFor)
      renderInputPath = tempInputPath
    }

    try {
      // NP2.5: флаги идут ПОСЛЕ `-o <out>` — разбор командной строки движка их там и ждёт
      // (GnauralApp.pas:1663; форму запирает gnaural-no-duration.test.ts, который зовёт движок
      // ровно так же).
      const child = Bun.spawn([aExePath, renderInputPath, "-o", aOutputWavPath, ...aExtraArgs], {
        cwd: aCwd,
        // EPM2.1 (EPM-D6): stdout целиком, как stderr, — в нём итоговая строка процесса.
        stdout: "pipe",
        stderr: "pipe",
      })
      aHooks?.onSpawn?.(child.pid) // ET4.3: PID — в единый пропуск (приоритет, обрыв брошенного)
      const [stdoutText, stderrText, exitCode] = await Promise.all([
        readRenderStdout(child.stdout, aHooks?.onStdoutLine), // SLW1.4: пульс движка — по ходу
        new Response(child.stderr).text(),
        child.exited,
      ])
      const stats = parseRenderStats(stdoutText)
      if (stats !== null) aHooks?.onStats?.(stats)
      if (exitCode !== 0) {
        throw new Error(`gnaural render failed (exit ${exitCode}): ${stderrText.trim()}`)
      }
      if (!existsSync(aOutputWavPath)) {
        throw new Error("gnaural render produced no output WAV")
      }
    } finally {
      if (tempInputPath !== null) {
        await unlink(tempInputPath).catch(() => undefined)
      }
    }
  }

/**
 * IR8.2: render ONLY [aStartSec, aEndSec) of a schedule. The result is byte-identical to that slice
 * of a full render (IR2.1), which is what makes it safe to splice into an already-open analysis.
 *
 * Returns the window the renderer actually used — it snaps outward to the control-tick grid and
 * extends a window that reaches the tail, so the caller must splice by THIS, not by what it asked
 * for. Returns null when the schedule does not support ranged rendering (exit code 2), leaving the
 * caller to fall back to a full render.
 */
const defaultRenderGnauralRange =
  (aExePath: string, aCwd: string, aTempDirFor: ScheduleTempDirFn): GnauralRangeRenderFn =>
  async (aInputPath, aOutputWavPath, aStartSec, aEndSec, aExtraArgs, aHooks) => {
    const original = await readFile(aInputPath, "utf8")
    const singleLoop = original.replace(GNAURAL_LOOPS_TAG, "<loops>1</loops>")
    let renderInputPath = aInputPath
    let tempInputPath: string | null = null
    if (singleLoop !== original) {
      // Тот же режущий случай, что и у полного рендера, только цена выше: расписание, отрендеренное
      // из чужой папки без переписывания ссылок, молча теряет каждый PCM-голос — в середину анализа
      // вклеилась бы почти тишина. Поэтому writeScheduleWorkCopy переписывает ссылки ВСЕГДА, когда копия
      // уезжает из папки исходника.
      tempInputPath = await writeScheduleWorkCopy(aInputPath, singleLoop, "slr", aTempDirFor)
      renderInputPath = tempInputPath
    }
    try {
      // NP2.5 (NP-D19/NP-D20): флаг передаётся и сюда. На расписании БЕЗ длительности движок
      // ответит `--range is not supported for this schedule` кодом 2 — то есть той же дорогой, что
      // и всякое другое неподходящее для диапазона расписание, и вызывающий уйдёт на полный рендер
      // (ниже), где флаг уже сработает. Убирать его здесь было бы хуже: без флага тот же случай
      // вернул бы код 1, который вызывающий считает НАСТОЯЩИМ отказом.
      const child = Bun.spawn(
        [aExePath, renderInputPath, "-o", aOutputWavPath, "--range", String(aStartSec), String(aEndSec), ...aExtraArgs],
        { cwd: aCwd, stdout: "pipe", stderr: "pipe" },
      )
      aHooks?.onSpawn?.(child.pid) // ZAC-D7: PID куска — в единый пропуск, приоритет и обрыв целятся в этот процесс
      const [stdoutText, stderrText, exitCode] = await Promise.all([
        readRenderStdout(child.stdout, aHooks?.onStdoutLine), // SLW1.4: пульс куска — по ходу
        new Response(child.stderr).text(),
        child.exited,
      ])
      const stats = parseRenderStats(stdoutText) // EPM2.1: итоговая строка куска — в след пропуска
      if (stats !== null) aHooks?.onStats?.(stats)
      if (exitCode === 2) return null // this schedule cannot be rendered by range
      if (exitCode !== 0) {
        throw new Error(`gnaural ranged render failed (exit ${exitCode}): ${stderrText.trim()}`)
      }
      const match = /Range: firstFrame=(\d+) frameCount=(\d+)/.exec(`${stdoutText}\n${stderrText}`)
      if (match === null) {
        throw new Error("gnaural ranged render did not report its window")
      }
      if (!existsSync(aOutputWavPath)) {
        throw new Error("gnaural ranged render produced no output WAV")
      }
      return { firstFrame: Number(match[1]), frameCount: Number(match[2]) }
    } finally {
      if (tempInputPath !== null) {
        await unlink(tempInputPath).catch(() => undefined)
      }
    }
  }

const defaultStatFile: StatFileFn = async (aPath) => {
  const info = await stat(aPath)
  return { mtimeMs: info.mtimeMs }
}

/** F-0020: лежит ли файл на диске ПРЯМО СЕЙЧАС. Асинхронно — это путь запроса, не старта. */
const fileExists = async (aPath: string): Promise<boolean> =>
  await stat(aPath).then(() => true, () => false)

export class SpectrogramAudioSource {
  private readonly gnauralExePath: string
  private readonly gnauralCwd: string
  private readonly tempRoot: string
  private readonly renderGnaural: GnauralRenderFn
  private readonly renderGnauralRange: GnauralRangeRenderFn
  private readonly statFile: StatFileFn
  private readonly wavCache?: SpectrogramWavCacheFn
  private readonly projectMuteMap: (aFilePath: string) => Promise<ReadonlyMap<number, boolean>>
  private readonly projectTempDir: ScheduleTempDirFn
  private readonly diag: (aLine: string) => void
  /** ET4.3: учёт спроса вкладок этого сокета в едином пропуске (нет — не учитывается). */
  private readonly renderDemand: { readonly control: RenderDemandControl; readonly owner: string } | undefined
  /** ZAC-D7: единый пропуск для кусков (нет — прямой запуск движка). */
  private readonly renderPass: Pick<RenderPass, "renderOnce"> | undefined
  /** ZAC-D7: идущие рендеры кусков по ключу пропуска (путь куска) — окно, которое получат все ждущие этого куска. */
  private readonly rangeRenders = new Map<string, Promise<{ readonly firstFrame: number; readonly frameCount: number } | null>>()
  /**
   * score-levels-wait SLW1.4: ключ содержимого и ревизия куска считаются асинхронно (чтение файла, stat), а потолок
   * брошенных обрывает СТАРЕЙШИЙ по приходу в пропуск (SWR-D5). Очередь FIFO держит порядок прихода кусков в пропуск
   * таким же, как порядок вызовов, — как было, когда кусок шёл в пропуск сразу.
   */
  private chunkKeyQueue: Promise<unknown> = Promise.resolve()
  /** NP2.5 (NP-D20): источник длительности для расписания без собственного конца; null — умолчания
   *  клиентом не присланы (NP-D16), флаг не подставляется. */
  private readonly fallbackDurationSec: () => number | null
  private readonly cache = new Map<string, CacheEntry>()
  // SA2.2 (F-0032, SA-D1): рецепты сборки полного WAV, ключ — тот же contentHash, что у тайлов.
  // Insertion-order LRU: наборов «соло» на экране 2-3, рецепт живёт от заплатки до фонового
  // рендера (~секунды) — 8 хватает с запасом, а протухшие не копятся.
  private readonly wavAssemblies = new Map<string, WavSpliceRecipe>()

  constructor(aOptions: SpectrogramAudioSourceOptions = {}) {
    const gnauralPath = resolveGnauralExecutablePath()
    this.gnauralExePath = aOptions.gnauralExePath ?? gnauralPath.gnauralExePath
    this.gnauralCwd = aOptions.gnauralCwd ?? gnauralPath.gnauralCwd
    this.tempRoot = aOptions.tempRoot ?? tmpdir()
    this.projectTempDir = aOptions.projectTempDir ?? (async () => null)
    this.renderGnaural =
      aOptions.renderGnaural ?? defaultRenderGnaural(this.gnauralExePath, this.gnauralCwd, this.projectTempDir)
    this.renderGnauralRange =
      aOptions.renderGnauralRange ??
      defaultRenderGnauralRange(this.gnauralExePath, this.gnauralCwd, this.projectTempDir)
    this.statFile = aOptions.statFile ?? defaultStatFile
    this.wavCache = aOptions.wavCache
    this.projectMuteMap = aOptions.projectMuteMap ?? (async () => new Map())
    this.diag = aOptions.diag ?? ((): void => undefined)
    this.renderDemand = aOptions.renderDemand
    this.renderPass = aOptions.renderPass
    this.fallbackDurationSec = aOptions.fallbackDurationSec ?? ((): number | null => null)
  }

  /**
   * NP2.5 (NP-D19): аргументы `--fallback-duration` для ОЧЕРЕДНОГО вызова движка. Спрашиваются
   * заново на каждый рендер — Настройки меняются без перезапуска сервера.
   *
   * Подставляются во ВСЕ вызовы `-o`, а не только в те, где расписание кончиться не может: по
   * NP-D19 движок игнорирует флаг на расписании С длительностью (предупреждение в stderr, рендер
   * байт в байт тот же) именно затем, чтобы вызывающему не приходилось знать ответ ДО запуска
   * движка — то самое знание, ради которого движок и запускают.
   */
  private renderExtraArgs(): readonly string[] {
    return fallbackDurationArgs(this.fallbackDurationSec())
  }

  /**
   * new-project NP2.6 (NP-D20, правило ключа из NP2.5): адрес содержимого для ЭТОГО текста рендера —
   * ровно тот `contentHash`, который получит хэндл `acquire` на том же тексте и наборе соло.
   *
   * Зачем метод, если формула экспортирована функцией. Формула требует третьим аргументом
   * длительность из Настроек, а её знает ТОЛЬКО источник: значение приходит инъекцией хоста
   * (`fallbackDurationSec`, NP-D16) и меняется без перезапуска. Сессия, считавшая ключ тёплого
   * (в памяти) анализа сама, про длительность знать не могла — и у расписания БЕЗ собственного конца
   * отдавала прежний анализ после смены Настроек. Спрашивать здесь, а не передавать значение
   * наружу, — чтобы правило «что попадает в ключ» осталось в одном месте на все кэши: дисковый WAV,
   * тайлы и тёплый анализ.
   */
  gnauralContentHashFor(aRenderInputXml: string, aSoloVoiceIds: readonly number[]): string {
    return gnauralTileContentHash(aRenderInputXml, aSoloVoiceIds, this.fallbackDurationSec())
  }

  /**
   * SA2.2 (SA-D1): после успешной заплатки сессия оставляет здесь рецепт «как собрать полный WAV
   * ревизии aContentHash из байтов»: прошлый полный WAV этого набора + куски заплаток по их
   * фактическим окнам. Промах кэша по этому же хешу тогда СОБИРАЕТ файл вместо второго запуска
   * Gnaural на ту же правку. Рецепт одноразовый (см. createEntry) и обязан переживать проверку
   * файлов при употреблении — регистрация ничего не проверяет и не обещает.
   */
  registerWavAssembly(aContentHash: string, aRecipe: WavSpliceRecipe): void {
    this.wavAssemblies.delete(aContentHash)
    this.wavAssemblies.set(aContentHash, aRecipe)
    while (this.wavAssemblies.size > 8) {
      const oldest = this.wavAssemblies.keys().next().value
      if (oldest === undefined) break
      this.wavAssemblies.delete(oldest)
    }
  }

  /**
   * ET4.3 (ET-D8): состояние спроса вкладки этого сокета на файл — «background» (вкладка ушла в фон),
   * «closed» (вкладка закрыта) или «active». Идёт в единый пропуск, где от него зависит приоритет
   * процесса рендера файла и обрыв брошенного. Ничего не делает без `renderDemand`.
   */
  setFileDemand(aFilePath: string, aState: FileDemandState): void {
    this.renderDemand?.control.setFileState(this.renderDemand.owner, projectIdentityKey(resolve(aFilePath)), aState)
  }

  /** ET4.3: сокет закрылся — все его спросы сняты (рендеры, которые ждали только его, становятся брошенными). */
  dropDemands(): void {
    this.renderDemand?.control.dropOwner(this.renderDemand.owner)
  }

  /**
   * Resolve a (validated) source file to a WAV handle the worker can open.
   *
   * GT4.3 (GT-D17): `aSoloVoiceIds` (gnaural only) renders a "solo" copy with just those voices
   * audible (all others muted) so a lane can show the spectrum/waveform of exactly its voice set.
   * The set is normalized (sorted, deduped) into the cache key, so each distinct solo shares one
   * render and is refcounted/cleaned up like any other. An empty set = the full mix (unchanged).
   */
  async acquire(
    aFilePath: string,
    aFileKind: AudioFileKind,
    aSoloVoiceIds: readonly number[] = [],
    aOptions: SpectrogramAcquireOptions = {},
  ): Promise<SpectrogramWavHandle> {
    const resolvedPath = resolve(aFilePath)
    // ET4.3: спрос вкладки живой ДО любого await — рендер, который запустит этот acquire, получит обычный
    // приоритет с первой секунды (а уже идущий брошенный/фоновый этого файла вернётся к нему).
    if (aOptions.activate === true) this.setFileDemand(resolvedPath, "active")
    const { mtimeMs } = await this.statFile(resolvedPath)
    const solo = [...new Set(aSoloVoiceIds)].sort((a, b) => a - b)

    // wave-spectrum-cache WC2.3: content-address identity for the tile disk cache. A .gnaural hashes
    // its schedule content (+ solo), so a touch reuses tiles but an edit/solo change does not; a
    // pass-through wav/flac hashes kind+path+mtime (mtime is the only edit signal for a raw file).
    // incremental-resynth IR1.1 (IR-D2): "its schedule content" is now the AUDIBLE scope of the
    // render input (solo applied, provably-inaudible voices reduced to id+duration), so editing one
    // voice no longer invalidates the WAV + tiles of every OTHER voice's solo lane.
    const renderInputXml =
      aFileKind === "gnaural" ? await this.readRenderInput(resolvedPath, solo) : undefined
    const audibleFingerprint =
      renderInputXml === undefined ? null : gnauralAudibleFingerprint(renderInputXml)
    // new-project NP2.5 (NP-D20): у расписания БЕЗ собственного конца звук определяет не только
    // текст файла, но и длительность из Настроек, — значит она обязана быть в адресе и WAV, и
    // тайлов. У всех остальных расписаний движок флаг игнорирует байт в байт (NP-D19), и кусок
    // ключа пуст: иначе первая же правка Настроек обнулила бы весь дисковый кэш зря.
    const fallbackDiscriminator =
      renderInputXml === undefined
        ? ""
        : fallbackDurationDiscriminator(renderInputXml, this.fallbackDurationSec())
    const contentHash =
      renderInputXml !== undefined && audibleFingerprint !== null
        ? gnauralTileContentHashOfFingerprint(audibleFingerprint, solo, fallbackDiscriminator)
        : createHash("sha1").update(`${aFileKind}|${resolvedPath}|${mtimeMs}`).digest("hex")

    // VM1.3 (owner 2026-07-29): the LIVE-render key must carry the content hash, not just the mtime.
    // Voice mute is project data (PR2.4) and leaves the .gnaural untouched, so a mute toggle produced
    // the same key as the render before it: while any analysis still held the entry (the normal case
    // — the mix's L/R and every lane hold one), the muted open was served the UNMUTED wav in ~1 ms,
    // and the worker then filed tiles computed from it under the NEW content hash, poisoning the
    // persistent tile cache with audio that was never rendered.
    const key = `${aFileKind}:${resolvedPath}:${mtimeMs}:solo=${solo.join(",")}:${contentHash}`

    let entry = this.cache.get(key)
    // F-0020 (владелец 2026-08-12): «Удалил все кеши и проекты. Не закрывая программу, открыл файл
    // TibetianBowls. На графике общего спектра получаю ошибку open-analysis failed: File not found».
    // Запись в памяти переживает удаление файла: пока хоть один анализ её держит, refs>0 и она
    // отдаёт путь, которого больше нет. Дисковый кэш этим не страдает — там путь проверяется
    // (ensureFile) и рендер повторяется; страдала ровно эта, ЖИВАЯ, ветка. В следе владельца видно
    // обе: solo=2 live=0 (перерисовался), solo=mix live=1 (упал) — и ошибка была на ОБЩЕМ спектре.
    if (entry !== undefined && !(await fileExists(entry.wavPath))) {
      this.diag(`source acquire: cached wav vanished — dropping the live entry (${basename(entry.wavPath)})`)
      this.cache.delete(key)
      if (entry.tempDir !== null) {
        await rm(entry.tempDir, { recursive: true, force: true }).catch(() => undefined)
      }
      entry = undefined
    }
    const live = entry !== undefined
    // JF8.1: the identity of the bytes this acquisition will draw. `mtime` + `bytes` say WHICH
    // version of the file was read; `fp` (the audible fingerprint) says which render it maps to —
    // an unchanged fp after an edit means the picture legitimately did not move, a changed one that
    // it should have. `live=1` is a re-use of an in-memory entry, so no render happens at all.
    this.diag(
      `source acquire ${basename(resolvedPath)} kind=${aFileKind} solo=${solo.join(",") || "mix"}` +
        ` mtime=${mtimeMs} bytes=${renderInputXml?.length ?? 0}` +
        ` fp=${(audibleFingerprint ?? contentHash).slice(0, 10)} live=${live ? 1 : 0}`,
    )
    if (entry === undefined) {
      // SLW-D9: зритель — явный предикат или, по умолчанию, неотозванный `signal` открытия.
      const signal = aOptions.signal
      const viewer = aOptions.viewer ?? (signal === undefined ? undefined : () => !signal.aborted)
      entry = await this.createEntry(resolvedPath, aFileKind, solo, audibleFingerprint, fallbackDiscriminator, signal, viewer, aOptions.onProgress)
      this.cache.set(key, entry)
    }
    entry.refs += 1
    const acquired = entry

    let released = false
    const release = async (): Promise<void> => {
      if (released) {
        return
      }
      released = true
      acquired.refs -= 1
      if (acquired.refs <= 0) {
        // F-0020: под тем же ключом может уже лежать ДРУГАЯ запись — прежнюю выбросили, когда её
        // файл исчез, а держатели у неё оставались. Своё убираем, чужое не трогаем.
        if (this.cache.get(key) === acquired) this.cache.delete(key)
        if (acquired.tempDir !== null) {
          await rm(acquired.tempDir, { recursive: true, force: true }).catch(() => undefined)
        }
      }
    }

    return {
      wavPath: acquired.wavPath,
      fileKind: aFileKind,
      rendered: acquired.tempDir !== null,
      ownedWav: acquired.owned,
      mtimeMs,
      contentHash,
      ...(renderInputXml === undefined ? {} : { renderInputXml }),
      release,
    }
  }

  /**
   * The exact XML Gnaural will be handed for this acquisition: the source, with the non-solo voices
   * muted when a solo set is given. IR-D2 requires the fingerprint to describe the render INPUT
   * ("muted in the render about to happen"), not the file as it sits on disk.
   */
  /**
   * VM1.1: the EXACT text the renderer is fed — the file, with the project's voice mutes applied,
   * then the solo set.
   *
   * One definition, used both for hashing (the render cache key, the tile content hash) and for the
   * render itself. They used to be built separately, and the moment a mute map entered only one of
   * them the cache would have answered with audio that did not match its own key.
   *
   * Order matters and is deliberate: the project's mutes are the persistent state of the file, solo
   * is a transient "listen to this one voice" view — so solo is applied LAST and wins.
   */
  private async readRenderInput(
    aResolvedPath: string,
    aSoloVoiceIds: readonly number[],
  ): Promise<string> {
    const sourceXml = await readFile(aResolvedPath, "utf8")
    // VM-D1: the graphs used to read the file's own <voice_mute> tags, which PR2.4 left stale when it
    // moved mute into the project — so a muted-in-the-file voice stayed silent on the spectrogram no
    // matter what the user un-muted, while playback (which does apply the map) disagreed.
    const muted = applyVoiceMuteMap(sourceXml, await this.projectMuteMap(aResolvedPath))
    return aSoloVoiceIds.length > 0 ? muteNonSoloVoices(muted, aSoloVoiceIds) : muted
  }

  /**
   * VM1.1: a path the renderer can be pointed at that carries the effective render input. Returns
   * the source itself when nothing had to be changed, so the common case spawns no temp file.
   *
   * project-temp-files PTF2.1 round 2 (owner 2026-08-10: «в папке рядом с gnaural файлом появилось
   * несколько .slr и .solor файлов»). THIS is where `.solo`/`.solor` come from — the prefix is a
   * parameter, which is exactly why a grep for the file names in the owner's folder did not find it
   * and the first round moved only the two writers whose names were spelled out. The copy goes
   * through the same placement helper as every other one: the project's tmp, with the relative refs
   * absolutized (Gnaural resolves preparse generators and PCM audio relative to the schedule's own
   * directory, and an unrewritten copy elsewhere silently loses every PCM voice).
   */
  private async withRenderInputFile<T>(
    aResolvedPath: string,
    aSoloVoiceIds: readonly number[],
    aPrefix: string,
    aRun: (aInputPath: string) => Promise<T>,
  ): Promise<T> {
    const effective = await this.readRenderInput(aResolvedPath, aSoloVoiceIds)
    const original = await readFile(aResolvedPath, "utf8")
    if (effective === original) return aRun(aResolvedPath)

    const tempPath = await writeScheduleWorkCopy(aResolvedPath, effective, aPrefix, this.projectTempDir)
    try {
      return await aRun(tempPath)
    } finally {
      await unlink(tempPath).catch(() => undefined)
    }
  }

  private async createEntry(
    aResolvedPath: string,
    aFileKind: AudioFileKind,
    aSoloVoiceIds: readonly number[],
    aAudibleFingerprint: string | null = null,
    // NP2.5 (NP-D20): кусок ключа от `--fallback-duration`, посчитанный вызывающим по ТОМУ ЖЕ
    // тексту рендера, — второй раз читать файл ради него незачем.
    aFallbackDiscriminator = "",
    // SRD-D4: отзыв ожидания открытия — до единого пропуска (кэш WAV передаёт его в renderOnce).
    aSignal?: AbortSignal,
    // SLW-D9, D11: живой зритель и ход — тем же путём до пропуска.
    aViewer?: () => boolean,
    aOnProgress?: (aProgress: RenderProgress) => void,
  ): Promise<CacheEntry> {
    // ET4.3 (ET-D8): чей это спрос на рендер, если он случится; без учёта спроса — проигрыватель.
    const demand: RenderDemand | undefined =
      this.renderDemand === undefined
        ? undefined
        : { kind: "tab", owner: this.renderDemand.owner, fileKey: projectIdentityKey(aResolvedPath) }
    // wav + flac (and any other worker-decodable audio) pass straight to the worker.
    if (aFileKind === "wav" || aFileKind === "flac") {
      return { wavPath: aResolvedPath, tempDir: null, owned: false, refs: 0 }
    }
    if (aFileKind === "gnaural") {
      // wave-spectrum-cache WC1.3 (WC-D2): with a persistent disk cache, key the render on the
      // .gnaural CONTENT (sha1) + solo discriminator, so a re-open across a reload/restart reuses the
      // cached WAV instead of re-spawning Gnaural. The returned path is owned by the cache (tempDir
      // null -> never deleted here). The single-loop key namespace matches the HTTP render path, so
      // an unchanged full-mix schedule shares one WAV with the audio player/export.
      if (this.wavCache !== undefined) {
        // IR1.1 (IR-D2): audible-scope fingerprint of the render input. The solo set stays in the
        // discriminator as well — folding it into the fingerprint alone would let two solo sets with
        // an identical audible scope share one WAV, which is correct but buys nothing here and would
        // widen the blast radius of a bug in the reduction.
        const fingerprint =
          aAudibleFingerprint ??
          gnauralAudibleFingerprint(await this.readRenderInput(aResolvedPath, aSoloVoiceIds))
        // NP2.5: кусок про длительность приклеивается ПОСЛЕДНИМ и только когда он непуст — форма
        // «single-loop» и «single-loop|solo:…» обязана остаться прежней байт в байт, иначе весь
        // уже лежащий на диске кэш перестал бы находиться.
        const discriminator = [
          aSoloVoiceIds.length > 0 ? `single-loop|solo:${aSoloVoiceIds.join(",")}` : "single-loop",
          aFallbackDiscriminator,
        ].filter((aPart) => aPart !== "").join("|")
        // F-0029/TW5.1 (владелец 2026-08-18: «добавь в лог сообщение, которое однозначно покажет
        // состояние перерендера звука»). Раньше о судьбе готового WAV приходилось ДОГАДЫВАТЬСЯ по
        // времени: acquireMs около нуля — значит кэш ответил, секунды — значит Gnaural.exe работал.
        // Догадка плохая мера: она не говорит, ПОЧЕМУ промах, и молчит о том, для какого именно
        // отпечатка и набора соло звук лежит в кэше. Теперь это сказано прямо.
        const renderStart = Date.now()
        let rendered = false
        let assembled = false
        const solote = aSoloVoiceIds.join(",") || "mix"
        const wavPath = await this.wavCache({
          sourcePath: aResolvedPath,
          fingerprint,
          discriminator,
          ...(demand === undefined ? {} : { demand }),
          ...(aSignal === undefined ? {} : { signal: aSignal }),
          ...(aViewer === undefined ? {} : { viewer: aViewer }),
          ...(aOnProgress === undefined ? {} : { onProgress: aOnProgress }),
          set: aSoloVoiceIds.length > 0 ? `solo:${aSoloVoiceIds.join(",")}` : "mix",
          render: async (aOutWavPath, aHooks) => {
            // SA2.2 (SA-D1/SA-D8): промах кэша, и у сессии есть рецепт этой ревизии — СОБРАТЬ файл
            // из прошлого WAV + кусков вместо второго синтеза той же правки. Сборка идёт внутри
            // этого же замыкания, то есть под единым пропуском renderOnceInto: второй желающий ждёт
            // её, как ждал бы синтез, и T-47 стережёт и её. Рецепт одноразовый: берётся с
            // удалением — не удалась сборка, значит рецепт был битый, второй раз пробовать нечего.
            //
            // NP2.6 (NP-D20): адрес считается ТЕМ ЖЕ способом, что и `contentHash` хэндла, — с
            // куском про `--fallback-duration`. Кладёт рецепт сессия (registerWavAssembly) именно
            // под этим адресом, и без куска поиск разошёлся бы с укладкой у расписания без
            // собственного конца. У всех остальных кусок пуст, и адрес байт в байт прежний.
            const assemblyKey = gnauralTileContentHashOfFingerprint(
              fingerprint,
              aSoloVoiceIds,
              aFallbackDiscriminator,
            )
            const recipe = this.wavAssemblies.get(assemblyKey)
            if (recipe !== undefined) {
              this.wavAssemblies.delete(assemblyKey)
              try {
                await spliceWavFromRecipe(recipe, aOutWavPath)
                assembled = true
                return
              } catch (error) {
                // SA-D2: любой отказ сборки — штатный откат на честный полный синтез, и в следе он
                // обязан быть виден (прошлый WAV мог вымыться ретенцией, кусок — LRU кусков).
                this.diag(
                  `wav сборка НЕ УДАЛАСЬ solo=${solote} (${error instanceof Error ? error.message : String(error)})` +
                  ` — откат на полный синтез`,
                )
              }
            }
            rendered = true // колбэк зовут ТОЛЬКО при промахе кэша — это и есть признак
            return this.renderToWav(aResolvedPath, aSoloVoiceIds, aOutWavPath, aHooks)
          },
        })
        // Четыре состояния, а не два: после единого пропуска (F-0033) второй желающий ЖДЁТ чужой
        // рендер и получает готовый файл — по флагу это «из кэша», но по времени видно, что он
        // простоял секунды. Смешивать это с мгновенным попаданием нельзя: разбирая след, надо
        // отличать «звук уже был» от «звук доделывали при мне». СОБРАН (SA2.2) — звук новой
        // ревизии составлен из байтов прошлого WAV и куска заплатки, синтеза не было вовсе.
        const elapsed = Date.now() - renderStart
        const how = assembled
          ? "СОБРАН из прошлого WAV + куска"
          : rendered
            ? "ОТРЕНДЕРЕН ЗАНОВО"
            : elapsed >= 1000
              ? "дождался чужого рендера"
              : "взят из кэша"
        this.diag(
          `wav ${how} solo=${aSoloVoiceIds.join(",") || "mix"}` +
          ` fp=${fingerprint.slice(0, 10)} ms=${elapsed} файл=${basename(wavPath)}`,
        )
        return { wavPath, tempDir: null, owned: true, refs: 0 }
      }

      const tempDir = await mkdtemp(join(this.tempRoot, "mindwave-spectrogram-"))
      const wavPath = join(tempDir, "source.wav")
      try {
        await this.renderToWav(aResolvedPath, aSoloVoiceIds, wavPath)
      } catch (error) {
        await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
        throw error
      }
      return { wavPath, tempDir, owned: true, refs: 0 }
    }
    throw new Error(`spectrogram: unsupported audio kind "${aFileKind}"`)
  }

  /**
   * Render a .gnaural to a single-loop WAV at aOutWavPath (via the injected/default renderGnaural).
   * GT4.3: for a solo render, mute the non-solo voices in a temp copy and render that.
   * GT10.11 (owner req. 59): the solo copy MUST live next to the source (not in a temp dir) — Gnaural
   * resolves preparse generators + pcm audio files relative to the schedule's own directory.
   */
  private async renderToWav(
    aResolvedPath: string,
    aSoloVoiceIds: readonly number[],
    aOutWavPath: string,
    aHooks?: RenderSpawnHooks,
  ): Promise<void> {
    const extraArgs = this.renderExtraArgs() // NP2.5 (NP-D20): см. renderExtraArgs
    await this.withRenderInputFile(aResolvedPath, aSoloVoiceIds, "solo", (aInputPath) =>
      this.renderGnaural(aInputPath, aOutWavPath, extraArgs, aHooks),
    )
  }

  /**
   * IR8.2: the exact text the renderer would be fed (solo applied), WITHOUT rendering anything.
   * The session needs it before deciding whether an edit is local enough to patch instead of
   * re-render — asking `acquire` for it would mean paying for the render first, which is the whole
   * cost being avoided.
   */
  async peekRenderInput(
    aFilePath: string,
    aSoloVoiceIds: readonly number[] = [],
  ): Promise<string> {
    const solo = [...new Set(aSoloVoiceIds)].sort((a, b) => a - b)
    return this.readRenderInput(resolve(aFilePath), solo)
  }

  /**
   * IR8.2: render just [aStartSec, aEndSec) of a schedule to aOutWavPath, with the same solo muting
   * and single-loop rewrite a full render applies. Returns the window the renderer ACTUALLY used
   * (it snaps outward to the control-tick grid), or null when this schedule cannot be rendered by
   * range — in which case the caller must fall back to the full path.
   *
   * zero-anchor-chunks ZAC-D7 (F-0133, владелец 2026-11-24: «Рендер куска подчиняется тому же единому пропуску,
   * что и полный рендер»): с пропуском (`renderPass`) движок запускается через `renderOnce`. Ключ — путь куска
   * (тот же путь — тот же кусок: второй желающий ЖДЁТ первого, своим ждущим со своим спросом и отзывом), спрос —
   * как у полного рендера этого источника (вкладка сокета на файл, `createEntry`), метка в следе — «кусок …
   * solo=…». Уровень, idle, потолок брошенных и обрыв старейшего — пропуска, без изменений. `aOptions.signal` —
   * отзыв ЭТОГО ждущего (SRD-D3): отозванный получает RenderWithdrawnError, кусок идёт для остальных.
   */
  async renderRangeToWav(
    aFilePath: string,
    aSoloVoiceIds: readonly number[],
    aStartSec: number,
    aEndSec: number,
    aOutWavPath: string,
    aOptions: {
      readonly signal?: AbortSignal
      /**
       * score-levels-wait SLW-D14: адрес содержимого куска (`gnauralContentHashFor` текста рендера и набора) — часть
       * ключа отметки «остановлено»; нет — посчитать здесь (лишнее чтение файла).
       */
      readonly contentHash?: string
    } = {},
  ): Promise<{ readonly firstFrame: number; readonly frameCount: number } | null> {
    const resolvedPath = resolve(aFilePath)
    const solo = [...new Set(aSoloVoiceIds)].sort((a, b) => a - b)
    // VM1.1: the same effective input as the full render — a ranged chunk spliced from a schedule
    // with different mutes would put foreign audio into the middle of the analysis.
    const extraArgs = this.renderExtraArgs() // NP2.5 (NP-D20): см. renderExtraArgs
    const run = (aHooks?: RenderSpawnHooks) =>
      this.withRenderInputFile(resolvedPath, solo, "solor", (aInputPath) =>
        this.renderGnauralRange(aInputPath, aOutWavPath, aStartSec, aEndSec, extraArgs, aHooks),
      )
    const pass = this.renderPass
    if (pass === undefined) return run()

    const set = solo.length > 0 ? `solo:${solo.join(",")}` : "mix"
    const label = `${basename(resolvedPath)} кусок ${aStartSec.toFixed(3)}-${aEndSec.toFixed(3)}с solo=${solo.join(",") || "mix"}`
    const signal = aOptions.signal
    // Отозван до прихода — ни своего рендера, ни присоединения (как renderOnce, но до заведения общего окна:
    // иначе окно, которое никто не произведёт, ждали бы следующие).
    if (signal?.aborted === true) throw new RenderWithdrawnError(label)
    // SLW-D14: отметка «остановлено» куска — на содержимом, ЗАПРОШЕННОМ интервале и наборе, а не на пути куска (путь —
    // свежая папка на каждое открытие). Ревизия исходника — для снятия отметок правкой.
    const keyed = this.chunkKeyQueue.then(async () => ({
      contentHash: aOptions.contentHash ?? this.gnauralContentHashFor(await this.readRenderInput(resolvedPath, solo), solo),
      revision: await sourceRevision(resolvedPath),
    }))
    this.chunkKeyQueue = keyed.catch(() => undefined)
    const { contentHash, revision } = await keyed
    const contentKey = `chunk|${contentHash}|${aStartSec.toFixed(6)}-${aEndSec.toFixed(6)}|${set}`
    // Отзыв мог прийти, пока считались ключ и ревизия: то же правило, что и выше.
    if ((signal as AbortSignal | undefined)?.aborted === true) throw new RenderWithdrawnError(label)
    const demand: RenderDemand =
      this.renderDemand === undefined
        ? { kind: "player" }
        : { kind: "tab", owner: this.renderDemand.owner, fileKey: projectIdentityKey(resolvedPath) }
    const key = resolve(aOutWavPath)
    let shared = this.rangeRenders.get(key)
    let produce: Parameters<RenderPass["renderOnce"]>[2]
    // SLW-D14: пропуск может отказать сразу (ключ остановлен) — окно, заведённое этим вызовом, тогда отвергается здесь,
    // иначе присоединившиеся и `rangeRenderSettled` ждали бы его вечно.
    let refuseOwnWindow: ((aError: unknown) => void) | null = null
    let produced = false
    if (shared === undefined) {
      let resolveWindow: (aWindow: { readonly firstFrame: number; readonly frameCount: number } | null) => void = () => undefined
      let rejectWindow: (aError: unknown) => void = () => undefined
      const created = new Promise<{ readonly firstFrame: number; readonly frameCount: number } | null>((aResolve, aReject) => {
        resolveWindow = aResolve
        rejectWindow = aReject
      })
      created.catch(() => undefined)
      this.rangeRenders.set(key, created)
      void created.finally(() => {
        if (this.rangeRenders.get(key) === created) this.rangeRenders.delete(key)
      }).catch(() => undefined)
      shared = created
      refuseOwnWindow = rejectWindow
      produce = async (aJob) => {
        produced = true
        // SLW-D16: окно куска — итог ЗАДАНИЯ, а не попытки. Отказ попытки, погашенной за застой, пропуск поглощает и
        // запускает следующую; окно отвергается только отказом всего задания — после выхода процесса последней попытки
        // (ZAC-D8: папку куска удаляют, когда движок отпустил файл).
        aJob.finished.catch((aError: unknown) => rejectWindow(aError))
        const window = await run({ onSpawn: aJob.onSpawn, onStats: aJob.reportStats, onStdoutLine: aJob.onStdoutLine })
        // Процесс куска погашен (брошенный, застой, остановка): окна у этой попытки нет.
        if (aJob.isAborted()) throw new RenderAbortedError(label)
        resolveWindow(window)
      }
    } else {
      // Тот же кусок уже идёт: этот вызов — только ещё один ждущий в пропуске (свой спрос, свой отзыв).
      const running = shared
      produce = async () => {
        await running
      }
    }
    const request: RenderRequest = {
      demand,
      label,
      ...(signal === undefined ? {} : { signal, viewer: () => !signal.aborted }),
      contentKey,
      kind: "chunk",
      set,
      sourcePath: resolvedPath,
      revision,
      rangeSec: [aStartSec, aEndSec] as const,
    }
    try {
      await pass.renderOnce(key, request, produce)
    } catch (error) {
      if (refuseOwnWindow !== null && !produced) refuseOwnWindow(error)
      throw error
    }
    return await shared
  }

  /**
   * zero-anchor-chunks ZAC-D8: кусок, ждущих которого отозвали, в пропуске ещё идёт (брошенный — idle, под потолком,
   * или оборванный) и пишет в свой файл. Удалять его папку можно только когда движок отпустил файл — это обещание
   * исполняется по концу рендера куска (успех, отказ, обрыв), сразу — если такого рендера нет.
   */
  rangeRenderSettled(aOutWavPath: string): Promise<void> {
    const running = this.rangeRenders.get(resolve(aOutWavPath))
    return running === undefined ? Promise.resolve() : running.then(() => undefined, () => undefined)
  }

  /** Number of cached (live) entries — for tests/diagnostics. */
  get cachedCount(): number {
    return this.cache.size
  }

  /** Delete all outstanding temp renders (e.g. on server shutdown). */
  async dispose(): Promise<void> {
    const entries = [...this.cache.values()]
    this.cache.clear()
    await Promise.all(
      entries.map((entry) =>
        entry.tempDir === null
          ? Promise.resolve()
          : rm(entry.tempDir, { recursive: true, force: true }).catch(() => undefined),
      ),
    )
  }
}
