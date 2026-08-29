// ЗАМОК (SRK2.1, план MindWaveCore/docs/stop-refusal-kill) — находка F-0046:
// ОТКАЗ ДВИЖКА НА `stop` ОБЯЗАН ВЕРНУТЬ СЕССИЮ В ПРОСТОЙ, А НЕ ОСТАВИТЬ ЕЁ ВИСЕТЬ В `stopping`.
//
// ЧТО СТЕРЕЖЁТСЯ. Ветка `!aAck.ok` в `handleAck` возвращала транспорт в `idle` только для `load` и
// `start`. Для `stop` состояние не трогалось вовсе, а `stopping` — это состояние, из которого выход
// только по статусу `idle` или по смерти движка. Подтверждения после отказа больше не будет,
// значит транспорт залипал НАВСЕГДА:
//   * клиенту публиковалось [idle, loading, stopping] и больше ничего никогда (контроль с ok:true
//     на том же пути даёт [idle, loading, stopping, idle]);
//   * кнопка Пуск/Стоп навсегда оставалась «Стоп» — `canStop` истинен, пока сервер не в простое;
//   * «Пуск» по локальному wav уходил в очередь и НЕ СРАБАТЫВАЛ НИКОГДА: `maybeStartQueuedLocalPlayback`
//     ждёт статуса `idle`. Ровно та ловушка, о которой предупреждает комментарий FSC3.2 в
//     `AudioPage.vue`: «пользователь нажал Пуск, а не случилось ничего»;
//   * долг остановки (FSC3.3) оставался непогашенным и переотправлял `stop` на каждом подключении.
//
// ПОЧЕМУ ПОЧИНКА — УБИЙСТВО ПРОЦЕССА, А НЕ ЗАПИСЬ `idle` (SRK-D1, слово владельца 2026-08-29:
// «делаем kill-вариант»). Это НЕ вкусовое решение, оно прочитано в движке. У обработчика `gctStop`
// в `GnauralCore/cli/core/GnauralApp.pas` нет ни одного собственного условия отказа: он безусловно
// зовёт `stopPlayback(True)` и подтверждает успех. Единственный источник `ok:false` — исключение
// ВНУТРИ `stopPlayback`, пойманное общим `except` командного цикла. Значит отказ на `stop` означает
// ровно одно: движок сорвался на разборе аудиовывода и находится в НЕИЗВЕСТНОМ состоянии — играет
// он ещё или нет, снаружи не видно. И попросить его вежливо больше нельзя: на `quit` он в этом
// состоянии не выйдет, `Break` стоит ПОСЛЕ `emitCommandAck` в успешной ветке, а при исключении цикл
// продолжается.
//   Отвергнутая форма («добавить `stop` в тот же список, где `load` и `start`») объявила бы простой
//   при движке, который, возможно, продолжает звучать, — прямое нарушение QA-I48: «остановлено» —
//   утверждение о ДВИЖКЕ, а не о поле состояния. Два конкретных следствия, а не абстрактных:
//   проснувшаяся от `idle` очередь локального wav запустила бы звук ПОВЕРХ возможно играющего
//   движка, а следующий Пуск по .gnaural пошёл бы быстрой веткой `canStartLoadedFileDirectly` в
//   полуразрушенный процесс.
//
// ПРОВЕРЯЮТСЯ ДВА УТВЕРЖДЕНИЯ РАЗДЕЛЬНО (SRK-D6, наследуется от SSW-D5 и QA-I48):
//   (а) ДЕЙСТВИТЕЛЬНОСТЬ — процесс ДОБИТ: счётчик вызовов `kill()` на самом процессе вырос, а
//       следующий запуск порождает НОВЫЙ процесс;
//   (б) ПУБЛИКАЦИЯ — клиенту ушли ошибка, `audio_exit` и `idle`.
// Проверять только (б) НЕЛЬЗЯ: от отвергнутой формы, которая просто пишет `idle`, такой замок
// зазеленел бы. Здесь разделение не декоративное — оно ОТЛИЧАЕТ выбранную форму от отвергнутой.
//
// ПОЧЕМУ ЗАМОК НЕ МОЖЕТ ПОЗЕЛЕНЕТЬ ПО ПОСТОРОННЕЙ ПРИЧИНЕ:
//   * ОЖИДАЕМОЕ ЛОЖНО ДО ДЕЙСТВИЯ. Перед отказом проверяется, что транспорт именно `stopping`
//     (а не уже `idle`) и что процесс ещё НЕ убивали (`killCount === 0`). Без этого «после отказа
//     всё хорошо» было бы истинным и без починки — проверка, проходящая сама по себе;
//   * ПОЛОЖИТЕЛЬНЫЕ УСЛОВИЯ ВХОДА: `start` обязан УЙТИ в движок и быть ИМ ПРИНЯТ (ok:true) ДО
//     стопа. Это и есть случай находки — «движок принял start и отказал в stop», — и он же
//     доказывает, что запуск действительно был в полёте, а не отвалился раньше;
//   * ДВА КОНТРОЛЯ ПРОТИВ СЛИШКОМ ШИРОКОЙ ПОЧИНКИ: успешный `stop` на том же пути процесс НЕ
//     убивает, и отказ на `load`/`start` его тоже НЕ убивает (у них свой путь выхода — `idle`).
//     Без них зазеленела бы правка «убивать движок на любом отказе», которая рушила бы сессию от
//     безобидного «файл не найден»;
//   * ожидание — всегда по УСЛОВИЮ, фиксированных пауз нет (правило 5 QA-контура: фиксированная
//     пауза уже родила ложную находку F-0001).
//
// ПОЧЕМУ ЮНИТ, А НЕ СЦЕНАРИЙ UI. Настоящий движок отказ на `stop` выдать не может иначе как
// сорвавшись внутри PortAudio — воспроизвести это живьём нечем. Подменён РОВНО ОДИН шов,
// `Bun.spawn` (общая оснастка `./gnaural-fake-engine`, та же, на которой стоит T-68), сам класс
// сессии настоящий, а момент и исход подтверждения задаются тестом детерминированно.
//
// КРАСНЫЙ ДО ПОЧИНКИ — настоящий прогон 2026-08-29, 2 fail / 2 pass:
//   «отказ на stop добивает движок»          — killCount 0 вместо 1, клиенту [idle, loading,
//                                               stopping] без idle, audio_exit не публиковался;
//   «после отказа Пуск снова работает»       — spawnCount остался 1, транспорт не вышел из
//                                               stopping, второй запуск не состоялся вовсе.
// Зелёными и до починки были оба КОНТРОЛЯ — так и задумано: они стерегут не находку, а то, что
// починка не задела соседние пути.
import { existsSync } from "node:fs"
import { afterEach, describe, expect, test } from "bun:test"

import {
  EXAMPLES_ROOT,
  FIXTURE_A,
  type Harness,
  makeHarness,
  restoreInstalledEngine,
  waitFor,
} from "./gnaural-fake-engine"

afterEach(restoreInstalledEngine)

/**
 * Довести сессию ровно до случая находки: движок ПРИНЯЛ запуск, и в этот момент пользователь жмёт
 * Стоп — транспорт уходит в `stopping`, движку отправлен `stop`, и подтверждения на него ещё нет.
 *
 * Подтверждение на `start` даётся УСПЕШНЫМ (ok:true) НАМЕРЕННО: находка описывает именно движок,
 * который старт принял, а на стопе сорвался. Сессия это подтверждение отбрасывает штампом поколения
 * (F-0042, путь 2Б), поэтому `playing` не публикуется и транспорт остаётся `stopping`.
 */
const reachStoppingWithStartAccepted = async (aHarness: Harness): Promise<void> => {
  aHarness.engine.closeAckGate()
  await aHarness.session.start(FIXTURE_A, [EXAMPLES_ROOT])
  expect(aHarness.engine.ackOne()).toBe("load")
  await waitFor(() => aHarness.engine.commands().includes("start"), "start ушёл в движок")
  expect(aHarness.engine.ackOne()).toBe("start")

  aHarness.session.stop()
  await waitFor(() => aHarness.engine.commands().includes("stop"), "stop ушёл в движок")
  await waitFor(() => aHarness.published().at(-1) === "stopping", "транспорт вошёл в stopping")
}

describe("QA-I48 / F-0046: отказ движка на stop добивает движок, а не подвешивает сессию", () => {
  test("ОСНАСТКА ИСПРАВНА (контроль): УСПЕШНЫЙ stop возвращает в idle и процесс НЕ убивает", async () => {
    // Без этого контроля зелень замка ниже ничего не стоит: «транспорт вышел в idle» бывает
    // истинным и по вине оснастки. Заодно это сторож против слишком широкой починки — правка,
    // убивающая движок на КАЖДОМ стопе, покраснит именно здесь.
    const harness = makeHarness()
    expect(existsSync(FIXTURE_A)).toBe(true)

    await reachStoppingWithStartAccepted(harness)
    expect(harness.engine.killCount()).toBe(0)

    expect(harness.engine.ackOne()).toBe("stop")
    await waitFor(() => harness.published().at(-1) === "idle", "успешный stop довёл транспорт до idle")

    expect(harness.engine.killCount()).toBe(0)
    expect(harness.engine.spawnCount()).toBe(1)
    expect(harness.events().some((aEvent) => aEvent.type === "audio_exit")).toBe(false)
  })

  test("ЗАМОК: отказ на stop добивает движок и возвращает сессию в простой", async () => {
    const harness = makeHarness()
    await reachStoppingWithStartAccepted(harness)

    // ДО ДЕЙСТВИЯ ожидаемое ЛОЖНО по ОБОИМ утверждениям — иначе проверки прошли бы сами по себе.
    expect(harness.published().at(-1)).toBe("stopping")
    expect(harness.engine.killCount()).toBe(0)
    expect(harness.events().some((aEvent) => aEvent.type === "audio_exit")).toBe(false)

    expect(harness.engine.failOne("PortAudio: failed to close stream")).toBe("stop")

    // (а) ДЕЙСТВИТЕЛЬНОСТЬ: процесс добит. Смотрим на САМ ПРОЦЕСС, а не на опубликованный статус —
    //     запись `idle` без убийства (отвергнутая форма SRK-D1) эту проверку не прошла бы.
    await waitFor(() => harness.engine.killCount() > 0, "сессия добила процесс движка")
    expect(harness.engine.killCount()).toBe(1)

    // (б) ПУБЛИКАЦИЯ: клиенту сказали и об ошибке, и о смерти движка, и о простое.
    await waitFor(() => harness.published().at(-1) === "idle", "транспорт вернулся в idle")
    const errors = harness.events().filter((aEvent) => aEvent.type === "audio_error")
    expect(errors.length).toBe(1)
    expect(errors[0]).toMatchObject({ message: "PortAudio: failed to close stream" })
    expect(harness.events().some((aEvent) => aEvent.type === "audio_exit")).toBe(true)
    expect(harness.published().at(-1)).toBe("idle")
  })

  test("ПОСЛЕ ОТКАЗА Пуск снова работает: поднимается НОВЫЙ процесс и доходит до playing", async () => {
    // Смысл починки для пользователя, а не только для поля состояния. Именно это залипание и
    // ломало: при вечном `stopping` очередь локального запуска ждала `idle`, которого не будет, а
    // Пуск по .gnaural уходил бы в ПОЛУРАЗРУШЕННЫЙ процесс.
    const harness = makeHarness()
    await reachStoppingWithStartAccepted(harness)
    expect(harness.engine.spawnCount()).toBe(1)

    harness.engine.failOne("PortAudio: failed to close stream")
    await waitFor(() => harness.published().at(-1) === "idle", "сессия вернулась в простой")

    // Движок мёртв, значит следующий запуск обязан быть ХОЛОДНЫМ — это названная цена починки
    // (SRK-D3), и она проверяется, а не подразумевается.
    harness.engine.openAckGate()
    await harness.session.start(FIXTURE_A, [EXAMPLES_ROOT])
    await waitFor(() => harness.published().at(-1) === "playing", "второй запуск дошёл до playing")

    expect(harness.engine.spawnCount()).toBe(2)
    expect(harness.published().at(-1)).toBe("playing")
  })

  test("КОНТРОЛЬ ГРАНИЦЫ: отказ на load и на start движок НЕ убивает — у них свой путь выхода", async () => {
    // Сторож против слишком широкой починки «убивать на любом отказе». Отказ на `load` — это
    // бытовое «файл не найден/не разбирается»: движок исправен, рушить сессию незачем, и выход в
    // `idle` у этих команд уже есть. Если бы починка была написана над `!aAck.ok` целиком, этот
    // тест покраснел бы.
    const onLoadRefusal = makeHarness()
    onLoadRefusal.engine.closeAckGate()
    await onLoadRefusal.session.start(FIXTURE_A, [EXAMPLES_ROOT])
    await waitFor(() => onLoadRefusal.engine.commands().includes("load"), "load ушёл в движок")
    expect(onLoadRefusal.engine.failOne("Schedule file is not valid")).toBe("load")
    await waitFor(() => onLoadRefusal.published().at(-1) === "idle", "отказ на load вывел в idle")
    expect(onLoadRefusal.engine.killCount()).toBe(0)
    onLoadRefusal.engine.restore()

    const onStartRefusal = makeHarness()
    onStartRefusal.engine.closeAckGate()
    await onStartRefusal.session.start(FIXTURE_A, [EXAMPLES_ROOT])
    expect(onStartRefusal.engine.ackOne()).toBe("load")
    await waitFor(() => onStartRefusal.engine.commands().includes("start"), "start ушёл в движок")
    expect(onStartRefusal.engine.failOne("Already running")).toBe("start")
    await waitFor(() => onStartRefusal.published().at(-1) === "idle", "отказ на start вывел в idle")
    expect(onStartRefusal.engine.killCount()).toBe(0)
  })
})
