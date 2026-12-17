// GCY3.6 (план gnauralcity, GCY-D25, шаг 6a): КОНВЕЙЕР РЕНДЕРА WAV И КЭШ ЗВУКА — из
// `MindWaveCore/server/server.ts` (было `:139-142`, `:308-351`, `:382-748`) ДОСЛОВНО (GCY-D12): тела
// функций не тронуты, только обёрнуты в фабрику (отступ +2) и получили `export` там, где их зовёт хост.
//
// Почему фабрика. В `server.ts` эти функции замыкались на переменные модуля хоста — exe движка,
// каталоги кэша, манифест, секция голосов проекта, папка проекта, длительность из Настроек. Здесь те же
// значения приходят зависимостями и разворачиваются в ЛОКАЛЬНЫЕ переменные с ТЕМИ ЖЕ именами: текст тел
// остаётся прежним, и замок `full-export-end-rule.test.ts` вычисляет выражение дискриминатора полного
// экспорта на тех же именах (`voiceMuteFingerprint`, `muteMap`, `fallbackDurationSec`, `effectiveXml`).
// Все зависимости — значения, которые не переприсваиваются: деструктуризация их не «замораживает».
//
// Без побочных эффектов при импорте (файл тянут тесты): карта `rendersInFlight` — своя у каждого
// экземпляра фабрики; хост заводит один экземпляр на процесс, как и была одна карта.
//
// Хост: до шага 6b его зовёт `server.ts` (глубокий импорт, временно); с 6b — серверный модуль компонента.

import { mkdir, rename, stat, unlink } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { basename, dirname, extname, join } from "node:path"
import type { Subprocess } from "bun"

import { buildInlineContentDisposition } from "./audio-file-utils"
import { getAudioOutputCachePath, gnauralContentFingerprint } from "./audio-cache-key"
import type { AudioCacheManifest } from "./audio-cache-manifest"
import { applyVoiceMuteMap } from "./gnaural-solo-render"
// new-project NP2.5 (NP-D20): форма флага `--fallback-duration` и правило, по которому его значение
// попадает в ключ кэша. ОДНО определение на оба пути — HTTP-путь рендера здесь и WS-путь
// спектрограммы (spectrogram-audio-source) обязаны ключевать полномиксовый single-loop рендер
// одинаково, иначе их общая запись кэша расколется надвое.
import { endRuleDiscriminator, fallbackDurationArgs, fallbackDurationDiscriminator } from "./gnaural-fallback-duration"
import { writeScheduleWorkCopy, type ScheduleTempDirFn } from "./gnaural-schedule-refs"
import {
  RenderAbortedError,
  createRenderPass,
  parseRenderStats,
  readRenderStdout,
  sourceRevision,
  type RenderDemandControl,
  type RenderJobContext,
  type RenderPass,
} from "./render-pass"
import type { SpectrogramWavCacheFn } from "./spectrogram-audio-source"
import type { AudioFileKind, RenderStatusEvent } from "./protocol"
import { uiDiagAppend } from "./ui-diag-log"

export const ensureFile = async (aPath: string): Promise<boolean> => {
  try {
    return (await stat(aPath)).isFile()
  } catch {
    return false
  }
}

const getAudioFileMimeType = (aFileKind: AudioFileKind): string => {
  switch (aFileKind) {
    case "wav":
      return "audio/wav"
    case "flac":
      return "audio/flac"
    case "gnaural":
      return "application/xml; charset=utf-8"
  }
}

export type LocalAudioFileKind = Exclude<AudioFileKind, "gnaural">

const isLocalAudioFileKind = (aFileKind: AudioFileKind): aFileKind is LocalAudioFileKind => {
  return aFileKind === "wav" || aFileKind === "flac"
}

export const parseRequestedAudioFormat = (aValue: string | null): LocalAudioFileKind | null => {
  if (aValue === null || aValue === "") {
    return null
  }

  const normalizedValue = aValue.toLowerCase()
  if (normalizedValue === "wav" || normalizedValue === "flac") {
    return normalizedValue
  }

  throw new Error("format must be wav or flac")
}

const getOutputAudioFileName = (
  aSourceFilePath: string,
  aFileKind: LocalAudioFileKind,
): string => {
  return `${basename(aSourceFilePath, extname(aSourceFilePath))}.${aFileKind}`
}

// Part of the render cache key: a different project mute set is a different render.
export const voiceMuteFingerprint = (aMuteMap: ReadonlyMap<number, boolean>): string => {
  if (aMuteMap.size === 0) {
    return ""
  }

  const parts = [...aMuteMap.entries()]
    .sort((aLeft, aRight) => aLeft[0] - aRight[0])
    .map(([voiceId, muted]) => `${voiceId}=${muted ? 1 : 0}`)
  return `muted:${parts.join(",")}`
}

// Render a .gnaural to WAV for spectrogram display, forcing a SINGLE loop. Gnaural has no loop
// override flag, so we render a temp copy with <loops>1</loops>. This keeps files like
// "1 s x 4900 loops" (AndromedaHell) from producing an ~868 MB WAV the browser cannot decode.
const GNAURAL_LOOPS_TAG = /<loops>\s*\d+\s*<\/loops>/i

/** Что конвейер получает от хоста (до GCY3.6 — переменные модуля `server.ts` с теми же именами). */
export interface AudioRendererDeps {
  readonly gnauralExePath: string
  readonly gnauralCwd: string
  readonly audioRenderCacheDir: string
  readonly audioConversionCacheDir: string
  readonly audioCacheManifest: AudioCacheManifest
  /** Mute-проекция секции голосов проекта (PR2.4): часть ключа рендера. */
  readonly projectVoiceMuteMap: (aSourceFilePath: string) => Promise<Map<number, boolean>>
  /** Папка проекта под рабочие копии расписания (PTF1.2); null — проекта ещё нет. */
  readonly projectTempDir: ScheduleTempDirFn
  /** Длительность из Настроек «Новый проект» для расписания без собственного конца (NP-D20). */
  readonly fallbackDurationSec: () => number | null
  /** ET4.3: единый пропуск с учётом спроса (тесты подставляют свой с заглушками `setPriority` и обрыва);
   *  нет — свой, с настоящими `os.setPriority`/`taskkill` и следом в ui-diag.log. */
  readonly renderPass?: RenderPass
  /** score-levels-wait SLW-D15: публикация `render_status` своего пропуска (нет — без публикации; с `renderPass` не нужна). */
  readonly publishRenderStatus?: (aEvent: RenderStatusEvent) => void
}

/** SLW-D15, D18: команды единого диалога зависших рендеров и снимок их состояния. */
export interface RenderStatusControl {
  readonly stopAll: () => number
  readonly restartAll: () => number
  /** «Перерисовать всё» файла: погасить его рендеры, снять отметки, удалить его кэш рендеров (как `DELETE /api/audio/cache?source=`). */
  readonly redraw: (aSourcePath: string) => Promise<void>
  readonly snapshot: () => RenderStatusEvent[]
}

export interface AudioRenderer {
  /** Постоянный кэш рендера для WS-пути спектрограммы (WC1.2). */
  readonly spectrogramWavCache: SpectrogramWavCacheFn
  /** Ответ ручки `GET /api/audio/file`: исходник, конвертация или рендер .gnaural. */
  readonly createAudioFileResponse: (
    aFilePath: string,
    aFileKind: AudioFileKind,
    aRequestedFormat: LocalAudioFileKind | null,
    aSingleLoop?: boolean,
    /** SLW-D9, D12: обрыв HTTP-запроса — ТОЛЬКО предикат зрителя рендера (не отзыв ждущего). */
    aRequestSignal?: AbortSignal,
  ) => Promise<Response>
  /** ET4.3 (ET-D8): учёт спроса вкладок в едином пропуске — состояние файла у сокета и снятие сокета. */
  readonly renderDemand: RenderDemandControl
  /** zero-anchor-chunks ZAC-D7 (F-0133): ТОТ ЖЕ единый пропуск — для рендера кусков графика (сессия спектрограммы
   *  через источник звука сокета): спрос, приоритет, потолок брошенных и обрыв у куска те же, что у полного рендера. */
  readonly chunkRenderPass: Pick<RenderPass, "renderOnce">
  /** pcm-viz PCV1.1 (PCV-D3): декодер движка (`--convert-audio`) с кэшем конвертаций — источник сводки
   *  клипа (clip-summary.ts): wav 44100/16/стерео, ровно то, что движок играет; отказ — throw его текстом. */
  readonly convertAudioFile: (aSourceFilePath: string, aTargetFileKind: LocalAudioFileKind) => Promise<string>
  /** SLW-D15, D18: «Остановить всё» / «Запустить снова» / «Перерисовать всё» и снимок состояния для открытия сокета. */
  readonly renderStatus: RenderStatusControl
}

export const createAudioRenderer = (aDeps: AudioRendererDeps): AudioRenderer => {
  const {
    gnauralExePath,
    gnauralCwd,
    audioRenderCacheDir,
    audioConversionCacheDir,
    audioCacheManifest,
    projectVoiceMuteMap,
    projectTempDir,
    fallbackDurationSec,
  } = aDeps
  // ET4.3 (ET-D8): единый пропуск вынесен в render-pass.ts — там же приоритет процесса рендера и обрыв
  // брошенного. След (SWR-D6) — в тот же ui-diag.log, что и строки «wav ОТРЕНДЕРЕН ЗАНОВО».
  const renderPass = aDeps.renderPass ?? createRenderPass({
    diag: (aLine) => {
      try {
        uiDiagAppend([`${new Date().toISOString()} server | ${aLine}`])
      } catch {
        // хост без каталога диагностики (тест): след пропадает, рендер идёт
      }
    },
    // SLW-D15: состояние зависших рендеров — в ws-тему `"ui"` (модуль передаёт свою публикацию).
    ...(aDeps.publishRenderStatus === undefined ? {} : { publish: aDeps.publishRenderStatus }),
  })

  /** NP-D19: хвост argv для ЛЮБОГО вызова `-o`. Пуст, когда умолчания не присланы. Подставляется во
   *  все вызовы без разбора: расписание С длительностью движок игнорирует флаг байт в байт — именно
   *  затем, чтобы серверу не приходилось знать ответ ДО запуска движка. */
  const renderFallbackDurationArgs = (): readonly string[] => fallbackDurationArgs(fallbackDurationSec())

  // F-0033 (RS2.1, владелец 2026-08-19): ЕДИНЫЙ ПРОПУСК на синтез WAV.
  //
  // Измерено пробником probe-render-concurrency: два процесса Gnaural.exe жили одно и то же окно
  // (14.8-21.9 с) и синтезировали ОДИНАКОВОЕ содержимое во временные файлы одного кэша — 25-минутная
  // дорожка (~264 МБ) дважды, и один результат выброшен переименованием поверх. Защиты от
  // одновременности не было ни в одном из двух мест, которые сюда рендерят.
  //
  // Ключ — ИТОГОВЫЙ ПУТЬ КЭША (RS-D1): его оба места вычисляют одинаково, и именно он означает «это
  // тот же самый звук». Ключи вызывающих по форме разные, и совпадение пришлось бы доказывать.
  //
  // Обещание кладётся в карту ДО первого await (RS-D3) — ровно на этом дефект и держался: пришедший
  // вторым видел пусто, потому что первый ещё не дошёл до записи.
  // ET4.3: карта и ожидание — в renderPass.renderOnce (render-pass.ts); ключ и «обещание до await» те же.

  const renderGnauralSpectrogramWav = async (aSourceFilePath: string, aViewer?: () => boolean): Promise<string> => {
    const muteMap = await projectVoiceMuteMap(aSourceFilePath)
    const muteFingerprint = voiceMuteFingerprint(muteMap)
    // wave-spectrum-cache WC1.1 (WC-D2): key the render on the .gnaural CONTENT (read once, reused for
    // the single-loop transform below) so a touch / no-op re-save reuses the cached WAV. The project
    // voice-mute set is external to the file and stays in the discriminator.
    // incremental-resynth IR1.1 (IR-D2): fingerprint the EFFECTIVE input (project mutes applied) and
    // only its audible scope, so an edit to a voice this render cannot hear reuses the cached WAV.
    const original = await Bun.file(aSourceFilePath).text()
    const effectiveXml = applyVoiceMuteMap(original, muteMap)
    const sourceFingerprint = gnauralContentFingerprint(effectiveXml)
    // new-project NP2.5 (NP-D20): у расписания БЕЗ собственного конца звук определяет ещё и
    // длительность из Настроек — она обязана быть в ключе, иначе смена Настроек отдала бы прежний
    // wav. У всех остальных кусок ПУСТ, и дискриминатор остаётся прежним байт в байт: класть
    // длительность в ключ всегда значило бы обнулять весь дисковый кэш при каждой правке Настроек.
    // Порядок кусков — тот же, что у спектрограммы (GnauralCore), чтобы полный микс без мьюта и соло
    // по-прежнему делил ОДНУ запись кэша между проигрывателем и графиком.
    const discriminator = [
      "single-loop",
      muteFingerprint,
      fallbackDurationDiscriminator(effectiveXml, fallbackDurationSec()),
    ].filter((aPart) => aPart !== "").join("|")
    const cachePath = await getAudioOutputCachePath(aSourceFilePath, "wav", audioRenderCacheDir, discriminator, sourceFingerprint)
    if (await ensureFile(cachePath)) {
      return cachePath
    }

    await mkdir(audioRenderCacheDir, { recursive: true })
    // F-0033: тот же единый пропуск, что и у пути спектра. Эти два места СПЕЦИАЛЬНО делят
    // пространство ключей (см. WC1.3 ниже), поэтому дублировать могут не только два спектра, но и
    // спектр с проигрывателем — защита в одном месте оставила бы дыру.
    // ET4.3 (ET-D8): HTTP-рендер — проигрыватель, он ВСЕГДА живой спрос: держит обычный приоритет, даже
    // когда все вкладки рендера освобождены.
    // SLW-D12: этот путь судится заодно (тот же пропуск); зритель — неразорванный HTTP-запрос.
    const revision = await sourceRevision(aSourceFilePath)
    return await renderPass.renderOnce(cachePath, {
      demand: { kind: "player" },
      label: basename(aSourceFilePath),
      kind: "full",
      set: muteFingerprint === "" ? "mix" : `mix|${muteFingerprint}`,
      sourcePath: aSourceFilePath,
      revision,
      ...(aViewer === undefined ? {} : { viewer: aViewer }),
    }, async (aJob) => {
      const singleLoopContent = applyVoiceMuteMap(original.replace(GNAURAL_LOOPS_TAG, "<loops>1</loops>"), muteMap)
      // PTF2.1 (владелец 2026-08-10): копия уезжает в папку проекта, а ссылки в ней переписываются в
      // абсолютные. Ограничение GT10.11 (требование № 59) при этом не нарушено: Gnaural резолвит
      // preparse-генераторы и wav PCM-голосов относительно папки расписания, но абсолютный путь берёт
      // как есть — измерено по GnauralSchedule.pas и подтверждено сравнением звука.
      const tempGnauralPath = await writeScheduleWorkCopy(aSourceFilePath, singleLoopContent, "sl", projectTempDir)
      const tempWavPath = join(audioRenderCacheDir, `.sl-${process.pid}-${randomUUID()}.wav`)
      aJob.setTempWav(tempWavPath) // ET4.3: обрыв брошенного удалит и его

      let exitCode: number
      let stderrText: string
      let stdoutText: string
      try {
        // NP2.5 (NP-D19): флаг дописывается ПОСЛЕ пути вывода — там его ждёт разбор командной строки
        // движка. Отказ расписания без длительности без флага доезжает до клиента текстом самого
        // движка: ниже бросается `stderrText.trim()`, а wav в этом случае не создаётся вовсе.
        const child = Bun.spawn([gnauralExePath, tempGnauralPath, "-o", tempWavPath, ...renderFallbackDurationArgs()], {
          cwd: gnauralCwd,
          stdin: "ignore",
          // EPM2.1 (EPM-D6): stdout читается ЦЕЛИКОМ (как stderr) — там итоговая строка процесса; поток,
          // который никто не читает, мог бы забить канал и остановить движок.
          stdout: "pipe",
          stderr: "pipe",
        })
        aJob.onSpawn(child.pid) // ET4.3: PID — в единый пропуск, приоритет и обрыв целятся в этот процесс
        ;[stdoutText, stderrText, exitCode] = await Promise.all([
          readRenderStdout(child.stdout, aJob.onStdoutLine), // SLW1.4: пульс движка — по ходу
          new Response(child.stderr).text(),
          child.exited,
        ])
      } finally {
        await unlink(tempGnauralPath).catch(() => undefined)
      }
      const stats = parseRenderStats(stdoutText) // EPM2.1: пик памяти и счёт PCM-голосов — в след пропуска
      if (stats !== null) aJob.reportStats(stats)

      if (aJob.isAborted()) {
        // ET4.3 (SWR-D5): процесс погашен обрывом брошенного — кэш не трогаем, временный WAV убираем.
        await unlink(tempWavPath).catch(() => undefined)
        throw new RenderAbortedError(basename(aSourceFilePath))
      }
      if (exitCode !== 0 || !(await ensureFile(tempWavPath))) {
        await unlink(tempWavPath).catch(() => undefined)
        throw new Error(stderrText.trim() || `Gnaural single-loop render failed with exit code ${exitCode}`)
      }

      try {
        await rename(tempWavPath, cachePath)
      } catch (error) {
        if (!(await ensureFile(cachePath))) {
          const message = error instanceof Error ? error.message : "Failed to finalize the single-loop render"
          throw new Error(message)
        }
        await unlink(tempWavPath).catch(() => undefined)
      }
      await audioCacheManifest.record(cachePath, aSourceFilePath, "wav", discriminator) // GT6.1
    })
  }

  // wave-spectrum-cache WC1.2 (WC-D2/WC-D4): the persistent render cache handed to the WS spectrogram
  // path (SpectrogramAudioSource) so it stops re-rendering a throwaway WAV to OS temp on every open.
  // MindWaveCore owns the cache dir + content-hash key + manifest + read-only lifetime; GnauralCore
  // owns the transform (single-loop + solo), supplied as the `render` closure and only run on a miss.
  // The key layout matches renderGnauralSpectrogramWav, so an unchanged full-mix schedule shares one
  // WAV with the HTTP audio player/export.
  const spectrogramWavCache: SpectrogramWavCacheFn = async ({ sourcePath, fingerprint, discriminator, render, demand, signal, viewer, onProgress, set }) => {
    const cachePath = await getAudioOutputCachePath(sourcePath, "wav", audioRenderCacheDir, discriminator, fingerprint)
    if (await ensureFile(cachePath)) {
      return cachePath
    }

    await mkdir(audioRenderCacheDir, { recursive: true })
    // F-0033: под единым пропуском — пришедший вторым за ЭТИМ ЖЕ звуком дождётся первого вместо того,
    // чтобы запустить второй Gnaural на те же 264 МБ.
    // ET4.3 (ET-D8): без `demand` вызывающий считается проигрывателем (живой спрос) — прежнее поведение.
    // SRD-D4 (F-0130): `signal` — отзыв ожидания отменённого открытия; рендер без ждущих становится брошенным.
    // SLW-D9, D11, D14: зритель и ход — от ждущего; ключ содержимого — путь кэша (в нём отпечаток и набор).
    const revision = await sourceRevision(sourcePath)
    return await renderPass.renderOnce(cachePath, {
      demand: demand ?? { kind: "player" },
      label: basename(sourcePath),
      signal,
      ...(viewer === undefined ? {} : { viewer }),
      ...(onProgress === undefined ? {} : { onProgress }),
      kind: "full",
      set: set ?? "mix",
      sourcePath,
      revision,
    }, async (aJob) => {
      const tempWavPath = join(audioRenderCacheDir, `.sp-${process.pid}-${randomUUID()}.wav`)
      aJob.setTempWav(tempWavPath)
      try {
        await render(tempWavPath, { onSpawn: aJob.onSpawn, onStats: aJob.reportStats, onStdoutLine: aJob.onStdoutLine })
      } catch (error) {
        await unlink(tempWavPath).catch(() => undefined)
        throw error
      }
      if (aJob.isAborted()) {
        // ET4.3 (SWR-D5): оборванный рендер (например, сборка без процесса) в кэш не попадает.
        await unlink(tempWavPath).catch(() => undefined)
        throw new RenderAbortedError(basename(sourcePath))
      }
      if (!(await ensureFile(tempWavPath))) {
        throw new Error("spectrogram render produced no output WAV")
      }

      try {
        await rename(tempWavPath, cachePath)
      } catch (error) {
        if (!(await ensureFile(cachePath))) {
          await unlink(tempWavPath).catch(() => undefined)
          throw error instanceof Error ? error : new Error("Failed to finalize the spectrogram render")
        }
        await unlink(tempWavPath).catch(() => undefined)
      }
      await audioCacheManifest.record(cachePath, sourcePath, "wav", discriminator)
    })
  }

  const createCachedAudioOutput = async (
    aSourceFilePath: string,
    aTargetFileKind: LocalAudioFileKind,
    aCacheDir: string,
    aCommandArgs: readonly string[],
    aSpawnFailureMessage: string,
    aReadFailureMessage: string,
    aMissingOutputMessage: string,
    aOptions?: {
      readonly discriminator?: string
      // project-store PR2.4: transformed .gnaural content to render INSTEAD of the source file. It
      // is staged next to the source (Gnaural resolves preparse/pcm relative to the schedule dir,
      // GT10.11) and substituted for the source path in the command args.
      readonly stagedGnauralContent?: string | null
      // new-project NP2.5 (NP-D20): хвост argv ПОСЛЕ пути вывода — сегодня это `--fallback-duration
      // <сек>`. Отдельным полем, а не внутри aCommandArgs: там путь исходника подменяется рабочей
      // копией по совпадению строки, и флаг в том же списке попал бы под ту же замену.
      readonly extraArgs?: readonly string[]
      /**
       * score-levels-wait SLW-D12: полный экспорт — под единым пропуском (спрос «проигрыватель»): PID, пульс, застой,
       * повтор, остановка. Нет — запуск мимо пропуска (`--convert-audio`, вне охвата).
       */
      readonly pass?: { readonly label: string; readonly viewer?: () => boolean }
    },
  ): Promise<string> => {
    await mkdir(aCacheDir, { recursive: true })

    const targetFilePath = await getAudioOutputCachePath(aSourceFilePath, aTargetFileKind, aCacheDir, aOptions?.discriminator ?? "")
    if (await ensureFile(targetFilePath)) {
      return targetFilePath
    }

    const targetExt = extname(targetFilePath)
    // SLW-D9: одна попытка = свой временный файл и свой процесс (под пропуском попыток может быть несколько).
    const produce = async (aJob: RenderJobContext | null): Promise<void> => {
      const tempFilePath = join(
        dirname(targetFilePath),
        `${basename(targetFilePath, targetExt)}.${process.pid}.${randomUUID()}.tmp${targetExt}`,
      )
      aJob?.setTempWav(tempFilePath)

      const stagedContent = aOptions?.stagedGnauralContent ?? null
      const stagedInputPath = stagedContent === null
        ? null
        : await writeScheduleWorkCopy(aSourceFilePath, stagedContent, "pm", projectTempDir) // PTF2.1
      const effectiveArgs = stagedInputPath === null
        ? aCommandArgs
        : aCommandArgs.map((aArg) => (aArg === aSourceFilePath ? stagedInputPath : aArg))

      let child: Subprocess<"ignore", "pipe", "pipe">
      try {
        child = Bun.spawn([
          gnauralExePath,
          ...effectiveArgs,
          tempFilePath,
          ...(aOptions?.extraArgs ?? []),
        ], {
          cwd: gnauralCwd,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        })
      } catch (error) {
        if (stagedInputPath !== null) {
          await unlink(stagedInputPath).catch(() => undefined)
        }
        const message = error instanceof Error ? error.message : aSpawnFailureMessage
        throw new Error(message)
      }
      aJob?.onSpawn(child.pid)

      let stdoutText: string
      let stderrText: string
      let exitCode: number

      try {
        [stdoutText, stderrText, exitCode] = await Promise.all([
          readRenderStdout(child.stdout, aJob?.onStdoutLine), // SLW1.4: пульс экспорта — по ходу
          new Response(child.stderr).text(),
          child.exited,
        ])
      } catch (error) {
        await unlink(tempFilePath).catch(() => undefined)
        const message = error instanceof Error ? error.message : aReadFailureMessage
        throw new Error(message)
      } finally {
        if (stagedInputPath !== null) {
          await unlink(stagedInputPath).catch(() => undefined)
        }
      }
      if (aJob !== null) {
        const stats = parseRenderStats(stdoutText)
        if (stats !== null) aJob.reportStats(stats)
        if (aJob.isAborted()) {
          // SLW-D9: попытка погашена (застой, остановка) — в кэш ничего, временный файл убираем.
          await unlink(tempFilePath).catch(() => undefined)
          throw new RenderAbortedError(aOptions?.pass?.label ?? basename(aSourceFilePath))
        }
      }

      if (exitCode !== 0) {
        await unlink(tempFilePath).catch(() => undefined)
        throw new Error(stderrText.trim() || stdoutText.trim() || `Audio conversion failed with exit code ${exitCode}`)
      }

      if (!(await ensureFile(tempFilePath))) {
        throw new Error(aMissingOutputMessage)
      }

      try {
        await rename(tempFilePath, targetFilePath)
      } catch (error) {
        if (!(await ensureFile(targetFilePath))) {
          const message = error instanceof Error ? error.message : "Failed to finalize converted audio output"
          throw new Error(message)
        }
      } finally {
        await unlink(tempFilePath).catch(() => undefined)
      }

      // GT6.1: record provenance — 'convert' for the conversion cache, else a gnaural 'render'.
      await audioCacheManifest.record(
        targetFilePath,
        aSourceFilePath,
        aTargetFileKind,
        aCacheDir === audioConversionCacheDir ? "convert" : "render",
      )
    }

    const pass = aOptions?.pass
    if (pass === undefined) {
      await produce(null)
      return targetFilePath
    }
    // SLW-D12, D14: ключ содержимого экспорта — путь его кэша (размер + время изменения исходника и формат).
    return await renderPass.renderOnce(targetFilePath, {
      demand: { kind: "player" },
      label: pass.label,
      kind: "export",
      set: "mix",
      sourcePath: aSourceFilePath,
      revision: await sourceRevision(aSourceFilePath),
      ...(pass.viewer === undefined ? {} : { viewer: pass.viewer }),
    }, produce)
  }

  const convertAudioFile = async (
    aSourceFilePath: string,
    aTargetFileKind: LocalAudioFileKind,
  ): Promise<string> => {
    return createCachedAudioOutput(
      aSourceFilePath,
      aTargetFileKind,
      audioConversionCacheDir,
      ["--convert-audio", aSourceFilePath],
      "Failed to spawn Gnaural audio conversion process",
      "Failed to read Gnaural audio conversion output",
      "Converted audio output file was not created",
    )
  }

  const renderGnauralAudioFile = async (
    aSourceFilePath: string,
    aTargetFileKind: LocalAudioFileKind,
    aViewer?: () => boolean,
  ): Promise<string> => {
    // project-store PR2.4: honour the project's mute overrides in the full render too.
    const muteMap = await projectVoiceMuteMap(aSourceFilePath)
    // NP2.5: текст расписания нужен теперь ВСЕГДА, а не только при наложении мьюта, — по нему
    // считается, есть ли у расписания собственный конец (правило ключа кэша ниже). Это один короткий
    // XML против рендера, ради которого сюда пришли.
    const sourceXml = await Bun.file(aSourceFilePath).text()
    const effectiveXml = muteMap.size === 0 ? sourceXml : applyVoiceMuteMap(sourceXml, muteMap)
    const stagedGnauralContent = muteMap.size === 0 ? null : effectiveXml

    return createCachedAudioOutput(
      aSourceFilePath,
      aTargetFileKind,
      audioRenderCacheDir,
      [aSourceFilePath, "-o"],
      "Failed to spawn Gnaural audio render process",
      "Failed to read Gnaural audio render output",
      "Rendered audio output file was not created",
      {
        // NP-D20: то же правило ключа, что у single-loop выше, — длительность в дискриминаторе ровно
        // у расписания без собственного конца; у всех прочих дискриминатор прежний байт в байт.
        discriminator: [
          voiceMuteFingerprint(muteMap),
          fallbackDurationDiscriminator(effectiveXml, fallbackDurationSec()),
          // NP-D40 (NP7.12): ключ этого кэша — size+mtime, отпечатка у него нет, и кусок правила конца
          // расписания (самый длинный голос) нужен ему явно; пуст у всех незатронутых расписаний.
          endRuleDiscriminator(effectiveXml),
        ].filter((aPart) => aPart !== "").join("|"),
        stagedGnauralContent,
        extraArgs: renderFallbackDurationArgs(),
        // SLW-D12: экспорт — под единым пропуском; зритель — неразорванный HTTP-запрос (не отзыв ждущего).
        pass: {
          label: `${basename(aSourceFilePath)} экспорт ${aTargetFileKind}`,
          ...(aViewer === undefined ? {} : { viewer: aViewer }),
        },
      },
    )
  }

  const createAudioFileResponse = async (
    aFilePath: string,
    aFileKind: AudioFileKind,
    aRequestedFormat: LocalAudioFileKind | null,
    aSingleLoop = false,
    aRequestSignal?: AbortSignal,
  ): Promise<Response> => {
    // SLW-D9: обрыв HTTP — только предикат зрителя; в `RenderRequest.signal` он не идёт, и здоровый рендер после
    // ухода клиента доходит до кэша на обычном приоритете.
    const viewer = aRequestSignal === undefined ? undefined : (): boolean => !aRequestSignal.aborted
    if (aRequestedFormat === null || aRequestedFormat === aFileKind) {
      return new Response(Bun.file(aFilePath), {
        headers: {
          "content-type": getAudioFileMimeType(aFileKind),
          "content-disposition": buildInlineContentDisposition(basename(aFilePath)),
          "cache-control": "no-store"
        }
      })
    }

    if (!isLocalAudioFileKind(aFileKind)) {
      // GT2.6 fix: the spectrogram fetch caps the render to one loop (small WAV that decodes);
      // the export/download path renders every loop as before.
      const renderedFilePath = aRequestedFormat === "wav" && aSingleLoop
        ? await renderGnauralSpectrogramWav(aFilePath, viewer)
        : await renderGnauralAudioFile(aFilePath, aRequestedFormat, viewer)
      return new Response(Bun.file(renderedFilePath), {
        headers: {
          "content-type": getAudioFileMimeType(aRequestedFormat),
          "content-disposition": buildInlineContentDisposition(getOutputAudioFileName(aFilePath, aRequestedFormat)),
          "cache-control": "no-store"
        }
      })
    }

    const transcodedFilePath = await convertAudioFile(aFilePath, aRequestedFormat)
    return new Response(Bun.file(transcodedFilePath), {
      headers: {
        "content-type": getAudioFileMimeType(aRequestedFormat),
        "content-disposition": buildInlineContentDisposition(getOutputAudioFileName(aFilePath, aRequestedFormat)),
        "cache-control": "no-store"
      }
    })
  }

  const renderStatus: RenderStatusControl = {
    stopAll: () => renderPass.stopAll(),
    restartAll: () => renderPass.restartAll(),
    // SLW-D18: кэш рендеров файла удаляется тем же путём, что `DELETE /api/audio/cache?source=…`.
    redraw: (aSourcePath) =>
      renderPass.redrawFile(aSourcePath, async () => {
        await audioCacheManifest.deleteBySource(aSourcePath)
      }),
    snapshot: () => renderPass.statusSnapshot(),
  }

  return {
    spectrogramWavCache,
    createAudioFileResponse,
    renderDemand: renderPass.control,
    chunkRenderPass: { renderOnce: renderPass.renderOnce },
    convertAudioFile,
    renderStatus,
  }
}
