unit GnauralApp;

{$mode objfpc}{$H+}

interface

uses
    SysUtils,
    GnauralSchedule,
    GnauralSynth,
    GnauralAudioOutput,
    GnauralAudioWriter,
    GnauralValidate;

type
    {***************************************************************************
     * TGnauralApp
     ***************************************************************************}
    TGnauralApp = class
private
    Fschedule               : TGnauralSchedule;
    Fsynth                  : TGnauralSynth;
    FaudioOutput            : TAudioOutput;
    FloadedFileName         : string;
    // TP3.1: progress is throttled by position advance, not whole seconds. FlastProgressPos is the
    // position at the last emit (-1 = none yet); FprogressIntervalSec is the adaptive step, set per
    // schedule so short loops still get ~PROGRESS_UPDATES_PER_LOOP updates.
    FlastProgressPos        : Double;
    FprogressIntervalSec    : Double;
    FoutputFileName         : string;
    // IR2.1 (incremental-resynth): -o renders only [FrangeStartSec, FrangeEndSec) when FrangeMode.
    FrangeMode              : Boolean;
    FrangeStartSec          : Double;
    FrangeEndSec            : Double;
    // NP-D20 (new-project, владелец 2026-09-16, п.17): --fallback-duration <sec>. Сколько рендерить
    // расписание, у которого своего конца нет (ни одного голоса с длительностью). 0 — флаг не задан.
    FfallbackDurationSec    : Double;

    procedure   clearLoadedSchedule;
    procedure   dumpSchedule;
    procedure   emitLoadedEvent;
    procedure   emitPlaybackProgressEvent(aPositionSec: Double; aLoop: Integer);
    procedure   emitPlaybackCompletedEvent;
    procedure   loadScheduleFile(const aFileName: string);
    // SLW-D7: run's tail for a .gnaural file (render to a file or live playback), under the pulse.
    function    loadAndRender(const aFileName: string): Integer;
    procedure   printInfo;
    procedure   printRenderStats;
    procedure   printUsage;
    procedure   rebuildSynth;
    // ESR1.1c/ESR-D5: результат — КОД ВЫХОДА ПРОЦЕССА (0 — quit/EOF, SERVER_EXIT_STDIN_FATAL —
    // авария пути ввода). run кладёт его в свой Result, Gnaural.pas — в ExitCode.
    function    runServer: Integer;
    // ESR1.1b: один элемент вычерпанного пакета stdin — по ИНДЕКСУ в нём (индекс нужен
    // заглядыванию вперёд, ESR-D3: смотреть можно только на команды ПОСЛЕ текущей).
    // True = движку велено завершиться (quit).
    function    execStdinCommand(aIndex: Integer): Boolean;
    // IR9.1: --selftest-rand-jump — bbRandJump must equal stepping the generator.
    function    runRandJumpSelfTest: Integer;
    // EPM1.2: --selftest-live-unmute <file.gnaural> <voice> — the live engine's synth unmutes a muted
    // PCM voice on the fly (gctMuteVoice's call) and it sounds, without rebuilding the synth.
    function    runLiveUnmuteSelfTest(const aFileName: string; aVoice: Integer): Integer;
    procedure   startAudioOutput;
    procedure   stopPlayback(aResetToStart: Boolean = False);

public
    constructor Create;
    destructor  Destroy; override;

    function    run: Integer;
    end;

implementation

uses
    // ESR-D6: из Windows остался РОВНО ОДИН вызов и только под {$IFDEF WINDOWS} — GetFileType в
    // stdinKindName, диагностика для поля server_ready.stdin (ESR-D5). САМО ЧТЕНИЕ от Windows не
    // зависит больше ничем: до ESR1.1b здесь висел tryReadStdinLineWithTimeout (GetStdHandle,
    // GetFileType, WaitForSingleObject, PeekNamedPipe, Sleep), и он удалён целиком вместе со
    // старым путём ввода. Sleep, оставшийся в НЕсерверном run, объявлен в SysUtils
    // (rtl/objpas/sysutils/osutilsh.inc); CP_UTF8 и SetTextCodePage — в System
    // (rtl/inc/systemh.inc); CtrlZMarksEOF — тоже System, через rtl/win/syswinh.inc.
    // Classes даёт TThread, SyncObjs — TCriticalSection и TEvent; оба юнита уже
    // собираются в этом проекте (GnauralSynth.pas, TSegmentWorker), новых зависимостей сборки нет.
    {$IFDEF WINDOWS}
    Windows,
    {$ENDIF}
    Classes,
    SyncObjs,
    LogCore,
    JsonLogWriter,
    GnauralVoiceSynth,
    GnauralPcmSource,
    GnauralControlProtocol,
    GnauralPulse;

const
    // TP3.1: aim for this many playback_progress updates per loop, clamped to [min, max] seconds.
    PROGRESS_UPDATES_PER_LOOP = 20;

    // ESR-D2: шаг главного цикла серверного режима — срок ожидания события читателя stdin, пока
    // устройство открыто. Он же задаёт ПОТОЛОК частоты прогресса: чаще, чем просыпается цикл,
    // playback_progress появиться не может. До ESR1.1a эта связь жила только в комментарии
    // («The control loop ticks every 100ms»), а нижняя граница интервала была отдельным числом 0.1 —
    // теперь она ВЫЧИСЛЯЕТСЯ из тика, и правка одного числа не может разойтись с другим.
    PROGRESS_TICK_MS = 100;
    PROGRESS_MIN_INTERVAL_SEC = PROGRESS_TICK_MS / 1000;
    // 1s keeps the old rate for long loops (and single-loop files).
    PROGRESS_MAX_INTERVAL_SEC = 1.0;

    // ESR-D2: ПОТОЛОК ОЧЕРЕДИ НЕПРОЧИТАННЫХ СТРОК stdin. Читатель блокирующий и быстрый, главный
    // поток между двумя вычерпываниями может стоять в открытии устройства (135..190 мс) — очередь
    // обязана иметь границу, иначе продюсер, которого никто не тормозит, съест память молча.
    //
    // ОТКУДА ЧИСЛО. Это НЕ подобранная константа: 100 000 непрочитанных строк управляющего
    // протокола — около 5 МБ JSON (типичная команда 40..60 байт), то есть примерно вся полоса
    // трубы за секунды непрерывной записи. Столько команд не бывает у медленного клиента: за одно
    // окно открытия устройства приложение шлёт единицы строк, а самый плотный сценарий набора
    // (gctEntry во внешний голос) идёт темпом расписания. Такое число непрочитанных строк
    // означает, что пишущая сторона сломана, а не что движок не успевает, — и тогда честный
    // ответ ей `fatal` + выход, а не тихий OOM (ESR-D5).
    STDIN_QUEUE_LIMIT = 100000;

    // ESR-D5: КОД ВЫХОДА СЕРВЕРНОГО РЕЖИМА ПРИ АВАРИИ ПУТИ ВВОДА. Занятые коды этого exe: 0 —
    // норма; 1 — ошибка доводов/загрузки в run; 2 — «--range не поддержан этим расписанием»
    // (его читают вызывающие, IR-D6); 255 — необработанное исключение (Gnaural.pas). 3 —
    // первый свободный, и он значит ровно одно: «читать команды стало нечем».
    SERVER_EXIT_STDIN_FATAL = 3;

    // ESR1.2 (надстройка ESR-D4): ЯВНАЯ ПАУЗА ПЕРЕД ОТКРЫТИЕМ УСТРОЙСТВА. Умолчание 0 —
    // НАДСТРОЙКИ НЕТ: ветка `start` не делает ни одного действия сверх ESR1.1b.
    //
    // ЧТО ЭТО. Полоса отмены `start` (ESR-D4) — всё время от команды до шага (3), перепроверки
    // очереди перед Pa_StartStream. Даром она равна времени открытия устройства, и это ДВА разных
    // числа: 135..190 мс на ПЕРВОМ открытии в жизни процесса и всего 40..60 мс в тёплом
    // (устройство уже открывалось). Тёплое окно измерено на ESR1.1b и записано в леджер: отменено
    // 20/20 при промежутке 30 мс, 8/20 при 50, 1/20 при 80, 0/20 при 150. Эта величина добавляет к
    // полосе ещё N мс ожидания ДО открытия — единственный рычаг, которым полосу можно сделать шире
    // тёплого окна.
    //
    // ПОЧЕМУ УМОЛЧАНИЕ 0, А НЕ «УДОБНОЕ» ЧИСЛО. Это НОВАЯ цена, которой в размене F-0047 не было:
    // там полоса брала свою ширину из сна опроса и не стоила НИ МИЛЛИСЕКУНДЫ задержки старта.
    // Здесь N мс — это N мс до первого звука, на каждый Пуск. В QA-I49 владелец выбирал ШАГ
    // ОПРОСА, и распространить тот выбор на задержку старта нельзя: это другая величина и другой
    // размен.
    //
    // КТО ВЫБИРАЕТ ЧИСЛО. Владелец на ESR3.1, из трёх вариантов с ИЗМЕРЕННЫМИ ОБЕИМИ сторонами:
    // (0) как сегодня, (1) бесплатное окно открытия, (2) окно + N. Выбор — правка ЭТОЙ строки;
    // ручка ниже остаётся инструментом замера, а не способом настройки в бою.
    //
    // РУЧКА ЗАМЕРА — ПЕРЕМЕННАЯ ОКРУЖЕНИЯ GNAURAL_START_CANCEL_GRACE_MS, а НЕ довод командной
    // строки: в бою движок поднимается ФИКСИРОВАННЫМ массивом доводов — Bun.spawn([exe,
    // "--server"], …) в gnaural-session.ts (~682), — и новый довод потребовал бы правки
    // продуктового TS ради замера. В БОЮ это работает само: сессия `env` не задаёт вовсе, и движок
    // наследует окружение приложения как есть. У ПРОБЫ сложнее, и это измерено (Bun 1.3.11): одного
    // `process.env.X = …` хватает только её половине над сырым движком — асинхронный spawn из
    // node:child_process читает `process.env` в момент вызова, а Bun.spawn без опции `env`
    // пользуется снимком окружения, снятым на СТАРТЕ процесса. Половине над приложением переменную
    // подкладывает тройник installSpawnTap (probe-stdin-poll-band.ts), расширяя опции настоящего
    // Bun.spawn; продуктовый код не меняется ни на строку и здесь. Читается ОДИН раз, в начале
    // runServer (applyStartCancelGraceOverride), и печатается в server_ready полем
    // startCancelGraceMs: и проба, и evidence обязаны видеть, с чем работал движок.
    //
    // ТИПИЗОВАННАЯ КОНСТАНТА, то есть переменная в памяти (та же природа, что у CtrlZMarksEOF из
    // System) — иначе переопределить её на запуске было бы нечем. {$J+} выставлен явно: полагаться
    // на умолчание режима для присваивания незачем, а {$PUSH}/{$POP} не дают ему протечь дальше.
    {$PUSH}{$J+}
    START_CANCEL_GRACE_MS: Integer = 0;
    {$POP}

{*******************************************************************************
* writeStdoutLine
*******************************************************************************}
procedure writeStdoutLine(const aLine: string);
begin
    WriteLn(aLine);
    Flush(Output);
end;

{*******************************************************************************
* writeStderrFatalLine — единственная форма отказа пути ввода (ESR-D5).
*
* Строка НЕ-JSON и идёт в stderr намеренно: forwardStream сессии (gnaural-session.ts) отдаёт строку
* stderr в emitError, то есть отказ доходит до пользователя сам. Узнаёт она её по началу «fatal: »
* (ENGINE_REFUSAL_LINE там же): прочие строки stderr — чужих библиотек, их она ошибкой не считает. Событие в stdout вместо этого было бы молчанием: разбор stdout знает только stdio_ack /
* server_ready / loaded / playback_* / level:"error" и выбросил бы незнакомое событие без следа.
* Flush — потому что процесс сразу за этим выходит.
*******************************************************************************}
procedure writeStderrFatalLine(const aText: string);
begin
    WriteLn(ErrOutput, 'fatal: ', aText);
    Flush(ErrOutput);
end;

{*******************************************************************************
* getCommandName
*******************************************************************************}
function getCommandName(aCmdType: TGnauralCmdType): string;
begin
    case aCmdType of
        gctLoad:
            Result := 'load';
        gctStart:
            Result := 'start';
        gctPause:
            Result := 'pause';
        gctResume:
            Result := 'resume';
        gctSeek:
            Result := 'seek';
        gctSetVolume:
            Result := 'set_volume';
        gctMuteVoice:
            Result := 'mute_voice';
        gctStop:
            Result := 'stop';
        gctQuit:
            Result := 'quit';
        gctEntry:
            Result := 'entry';
    else
        Result := 'unknown';
    end;
end;

{*******************************************************************************
* emitCommandAck
*******************************************************************************}
procedure emitCommandAck(aCmdType: TGnauralCmdType; aOk: Boolean;
    const aError: string = '');
begin
    writeStdoutLine(makeGnauralAck(getCommandName(aCmdType), aOk,
        aError));
end;

{*******************************************************************************
* emitStartCancelledEvent
*
* ESC-D2: пропущенный `start` НЕ отвечает stdio_ack. `ok:true` заявил бы, что играем; `ok:false`
* увёл бы управляющую сторону в ветку отказа, которая показывает пользователю сообщение об ОШИБКЕ,
* а это штатная отмена, а не ошибка. Отдельное событие TypeScript-сессия молча игнорирует
* (forwardStream разбирает stdio_ack / server_ready / loaded / playback_completed /
* playback_progress / level:"error" — и всё), но в логе оно остаётся для разбора.
*******************************************************************************}
procedure emitStartCancelledEvent(const aReason: string);
begin
    writeStdoutLine('{"event":"start_cancelled","reason":"' + jsonEscape(aReason) + '"}');
end;

{*******************************************************************************
* ЧИТАТЕЛЬ STDIN (ESR1.1a; решения ESR-D1, ESR-D2 плана engine-stdin-reader)
*
* ЗАЧЕМ. До ESR1.1a командный цикл опрашивал трубу сам, в tryReadStdinLineWithTimeout:
* WaitForSingleObject на handle анонимной трубы возвращается сразу (файловый handle не сигнализирует
* о данных), PeekNamedPipe даёт 0 байт, и ветка bytesAvail = 0 делала Sleep(100) — иначе цикл горел
* бы на 100 % ядра (F-0047, замок QA-I49). Отсюда задержка ответа 0..100 мс на ЛЮБУЮ команду и —
* главное — полная слепота цикла на всё время открытия устройства (135..190 мс) и остановки
* (208..222 мс): команды, пришедшие в это окно, ждали. Здесь ввод делает отдельный поток
* блокирующим ReadLn, а главный цикл ждёт событие.
*
* ТРИ ОБЯЗАТЕЛЬСТВА. Каждое — следствие проверенного факта RTL, а не гигиена; поэтому «прибраться»
* здесь нельзя (ESR-D1):
*
* (а) ЧИТАТЕЛЬ, СЕКЦИЯ, СОБЫТИЕ И ОБЕ ОЧЕРЕДИ — ПЕРЕМЕННЫЕ МОДУЛЯ И НЕ ОСВОБОЖДАЮТСЯ НИКОГДА.
*     TThread.Destroy на Windows зовёт Terminate и WaitFor (rtl/win/tthread.inc, TThread.SysDestroy),
*     а читатель почти всё время стоит внутри ReadLn и выйдет только по закрытию трубы: освободить
*     его — встать во взаимозамок на выходе из процесса. Освободить очередь при живом читателе —
*     use-after-free в чужом потоке. Отсюда: FreeOnTerminate := False, ни одного .Free/FreeAndNil и
*     ни одной ссылки в полях TGnauralApp (у объекта есть деструктор, у модуля — нет).
*     Очереди — ОБЪЕКТЫ намеренно: ссылка на класс не имеет неявной финализации, в отличие от
*     unit-level динамического массива или строки, которые компилятор освободил бы сам на выходе —
*     то есть ровно в тот момент, когда читатель может в них писать.
*
* (б) EXECUTE ЦЕЛИКОМ В try…except. Исключение, вышедшее из Execute, глотается ThreadProc
*     (Thread.FFatalException := AcquireExceptionObject, rtl/objpas/classes/classes.inc) — поток
*     умер бы МОЛЧА, а «команд нет» неотличимо от «читать больше некому». Ошибка кладётся в очередь
*     маркером sikFatal, а событие взводится в finally ВСЕГДА: главный поток обязан проснуться даже
*     тогда, когда не удалась сама укладка маркера. Образец — TSegmentWorker.Execute
*     (GnauralSynth.pas): явный except и обязательный сигнал.
*
* (в) В STDOUT ПИШЕТ ТОЛЬКО ГЛАВНЫЙ ПОТОК. Input/Output/ErrOutput — threadvar
*     (rtl/inc/systemh.inc), у каждого потока свой TextRec с собственным 256-байтовым буфером
*     поверх того же handle, и общего замка у текстового ввода-вывода FPC нет. Читатель не печатает
*     ничего: и ack, и события идут через writeStdoutLine из главного потока.
*
* КОДОВАЯ СТРАНИЦА. Первой строкой Execute — SetTextCodePage(Input, CP_UTF8). TextRec потока
* создаётся в InitThread (SysInitStdio, rtl/inc/thread.inc) заново, и кодовую страницу ему ставят
* не от DefaultSystemCodePage, а от GetConsoleCP (OpenStdIO в rtl/inc/text.inc, scpConsoleInput →
* Win32GetStandardCodePage). Расхождение не безобидно: fpc_Read_Text_AnsiStr КОНВЕРТИРУЕТ
* прочитанное, если CodePage потока не равна кодовой странице строки-приёмника, — то есть путь с
* кириллицей в `load` превратился бы в мусор (JF6.4 — та же грабелька, только на Output).
*
* ТРИ ЗАМКА ESR1.1c. Каждый закрывает свой способ «замолчать навсегда» (ESR-D2, ESR-D5):
*
* (г) УХОД ЧИТАТЕЛЯ ОБЪЯВЛЯЕТ ФЛАГ GstdinReaderGone, А НЕ TThread.Finished. Сторож главного цикла
*     обязан отличить «команд нет» от «читать больше некому», и ESR-D2 называл предикатом
*     Finished. По RTL он для этого негоден: ThreadProc (rtl/objpas/classes/classes.inc, ~249)
*     ставит Thread.FFinished := True ПОСЛЕ возврата из Execute — то есть ПОСЛЕ finally и его
*     SetEvent. У холостого движка ожидание бесконечно (High(Cardinal)), и молча умерший читатель
*     будит главный поток РОВНО ОДИН РАЗ; на этом единственном пробуждении Finished ещё False,
*     сторож промолчал бы, и цикл уснул бы навсегда. Поэтому флаг ставится ВНУТРИ finally, под
*     GstdinLock и ДО SetEvent: пробуждение, вызванное этим SetEvent — или любое следующее
*     (событие с автосбросом остаётся взведённым, пока его не заберут), — уже видит флаг.
*
*     ОБРАТНАЯ ГОНКА закрыта тем же порядком: главный поток снимает флаг ПОД ТЕМ ЖЕ ЗАХВАТОМ
*     СЕКЦИИ, что и обмен очередей (takeStdinBatch). Флаг, увиденный истинным в момент обмена,
*     означает «все укладки читателя уже позади», поэтому забранный этим же обменом пакет
*     содержит маркер EOF/fatal, если он был. Иначе закрытие трубы иногда выходило бы кодом
*     аварии вместо 0: маркер лежал бы в очереди СЛЕДУЮЩЕГО пакета, а сторож уже сработал бы.
*
* (д) ПОТОЛОК ОЧЕРЕДИ. STDIN_QUEUE_LIMIT непрочитанных строк — дальше читатель кладёт вместо
*     строки sikFatal и уходит (pushStdinLine). Обоснование числа — у константы.
*
* (е) CtrlZMarksEOF. Под Windows System заводит его равным true, и байт #26 в трубе означал бы
*     конец ввода. Снимает флаг runServer, ДО старта читателя — см. там.
*******************************************************************************}
type
    // Вид элемента очереди: строка ввода, конец ввода, авария читателя. Маркеры идут В ОЧЕРЕДИ, а
    // не отдельным флагом, чтобы порядок «сначала доставленные строки, потом конец» сохранялся сам
    // собой (QA-I45: доставленная команда обязана быть обработана).
    TStdinItemKind = (sikLine, sikEof, sikFatal);

    // ESR-D2: сырая строка превращается в TGnauralCommand ОДИН раз — при вычерпывании
    // (TStdinQueue.parseLines), в главном потоке. Дальше и исполнение (execStdinCommand), и
    // заглядывание вперёд (stdinCancellingCommandAfter) ходят по УЖЕ РАЗОБРАННОЙ команде и JSON
    // повторно не трогают.
    //   slpNone    — разбора не было: элемент ещё лежит в разделяемой очереди либо это не строка;
    //   slpBlank   — пустая строка: ни ответа, ни действия (так было и до ESR1.1b);
    //   slpBad     — не разобралась или команда неизвестна: ответ «unknown»;
    //   slpCommand — поле Cmd заполнено.
    TStdinLineParse = (slpNone, slpBlank, slpBad, slpCommand);

    TStdinItem = record
        Kind  : TStdinItemKind;
        Text  : string;
        Parse : TStdinLineParse;
        Cmd   : TGnauralCommand;
    end;

    TStdinItems = array of TStdinItem;

    {***************************************************************************
     * TStdinQueue — сырые элементы ввода. Сам по себе не потокобезопасен: все обращения идут либо
     * под GstdinLock (укладка, обмен и снимок), либо из главного потока по списку, которым он в
     * этот момент владеет единолично (см. takeStdinBatch).
     ***************************************************************************}
    TStdinQueue = class
    private
        Fitems  : TStdinItems;
        Fcount  : Integer;
    public
        procedure   add(aKind: TStdinItemKind; const aText: string);
        procedure   clear;
        function    get(aIndex: Integer): TStdinItem;
        procedure   parseLines;
        procedure   snapshotTo(out aItems: TStdinItems);
        property    Count: Integer read Fcount;
    end;

    {***************************************************************************
     * TStdinReader — единственный, кто читает stdin в серверном режиме.
     ***************************************************************************}
    TStdinReader = class(TThread)
    protected
        procedure   Execute; override;
    end;

var
    // ESR-D1(а): переменные МОДУЛЯ, не поля TGnauralApp, и ни одного освобождения — ни здесь, ни в
    // TGnauralApp.Destroy, ни в finalization (её у юнита нет намеренно).
    GstdinLock   : TCriticalSection = nil;
    GstdinEvent  : TEvent = nil;
    GstdinQueue  : TStdinQueue = nil;    // в него пишет читатель
    GstdinBatch  : TStdinQueue = nil;    // из него читает главный поток (снимок)
    GstdinReader : TStdinReader = nil;
    // ESR1.1c, пункт (г) шапки: читатель ушёл из Execute. Ставится в его finally под GstdinLock и
    // ДО SetEvent; снимается главным потоком тем же захватом секции, что и обмен очередей. В False
    // не возвращается никогда: читатель один на процесс и второго не бывает.
    GstdinReaderGone : Boolean = False;

{*******************************************************************************
* TStdinQueue.add
*******************************************************************************}
procedure TStdinQueue.add(aKind: TStdinItemKind; const aText: string);
begin
    if Fcount = Length(Fitems) then
    begin
        if Fcount = 0 then
            SetLength(Fitems, 64)
        else
            SetLength(Fitems, Fcount * 2);
    end;

    Fitems[Fcount].Kind := aKind;
    Fitems[Fcount].Text := aText;
    // Ячейка переиспользуется (массив не сжимается), поэтому разбор прошлой строки гасится ЯВНО:
    // иначе заглядывание вперёд увидело бы в снимке очереди чужую, давно исполненную команду.
    Fitems[Fcount].Parse := slpNone;
    Fitems[Fcount].Cmd.CmdType := gctUnknown;
    Inc(Fcount);
end;

{*******************************************************************************
* TStdinQueue.clear
*
* Массив намеренно НЕ сжимается — он переиспользуется каждым обменом; строки отпускаются явно,
* иначе одна длинная пачка держала бы свою память до конца процесса. Имя файла из разобранной
* команды — такая же строка, и отпускается здесь же.
*******************************************************************************}
procedure TStdinQueue.clear;
var
    i: Integer;
begin
    for i := 0 to Fcount - 1 do
    begin
        Fitems[i].Text := '';
        Fitems[i].Parse := slpNone;
        Fitems[i].Cmd.CmdType := gctUnknown;
        Fitems[i].Cmd.FileName := '';
    end;
    Fcount := 0;
end;

{*******************************************************************************
* TStdinQueue.get
*******************************************************************************}
function TStdinQueue.get(aIndex: Integer): TStdinItem;
begin
    Result := Fitems[aIndex];
end;

{*******************************************************************************
* TStdinQueue.parseLines — разбор ПРИ ВЫЧЕРПЫВАНИИ (ESR-D2).
*
* Зовётся из главного потока сразу после takeStdinBatch, когда пакетом владеет только он. Каждая
* строка разбирается ровно один раз за свою жизнь в пакете, и дальше по пакету ходят уже с готовым
* TGnauralCommand: и исполнение, и заглядывание вперёд (ESR-D3).
*
* Классификация повторяет ту, что до ESR1.1b жила внутри обработчика строки: пустая строка —
* молчание, неразобранная или неизвестная — ответ «unknown», всё остальное — команда.
*******************************************************************************}
procedure TStdinQueue.parseLines;
var
    i: Integer;
    line: string;
begin
    for i := 0 to Fcount - 1 do
    begin
        if Fitems[i].Kind <> sikLine then
        begin
            Fitems[i].Parse := slpNone;
            Continue;
        end;

        line := Trim(Fitems[i].Text);
        if line = '' then
            Fitems[i].Parse := slpBlank
        else if parseGnauralCommand(line, Fitems[i].Cmd)
            and (Fitems[i].Cmd.CmdType <> gctUnknown) then
            Fitems[i].Parse := slpCommand
        else
            Fitems[i].Parse := slpBad;
    end;
end;

{*******************************************************************************
* TStdinQueue.snapshotTo — копия элементов для заглядывания вперёд (ESR-D3/ESC-D5).
*
* Зовётся ТОЛЬКО под GstdinLock и НИЧЕГО не потребляет: Fcount не двигается, порядок исполнения
* команд не меняется — заглядывание не имеет права съесть ни строку, ни маркер.
*
* Копия делается под секцией намеренно: пока она держится, ячейка очереди сама держит ссылку на
* свою строку, поэтому счётчик ссылок никогда не падает до нуля в чужом потоке. Строки в копии
* разбираются уже ПОСЛЕ выхода из секции — под замком не должно происходить ничего, кроме
* копирования (ESR-D2).
*******************************************************************************}
procedure TStdinQueue.snapshotTo(out aItems: TStdinItems);
var
    i: Integer;
begin
    // Явный nil до SetLength: приёмник — out-параметр, и полагаться на то, что вызывающая сторона
    // его обнулила, незачем (иначе SetLength прочитал бы неинициализированную ссылку).
    aItems := nil;
    SetLength(aItems, Fcount);
    for i := 0 to Fcount - 1 do
        aItems[i] := Fitems[i];
end;

{*******************************************************************************
* pushStdinItem — положить элемент и разбудить главный поток.
*
* Зовётся ТОЛЬКО из потока-читателя. Событие взводится ПОСЛЕ укладки: главный поток, проснувшись,
* обязан увидеть уже готовый элемент, а не догонять его.
*******************************************************************************}
procedure pushStdinItem(aKind: TStdinItemKind; const aText: string);
begin
    GstdinLock.Enter;
    try
        GstdinQueue.add(aKind, aText);
    finally
        GstdinLock.Leave;
    end;

    GstdinEvent.SetEvent;
end;

{*******************************************************************************
* pushStdinLine — положить ПРОЧИТАННУЮ СТРОКУ, соблюдая потолок очереди (ESR-D2/ESR-D5).
*
* Зовётся ТОЛЬКО из потока-читателя. Результат False = потолок пробит: вместо строки в очередь лёг
* маркер sikFatal, и читателю надлежит уйти — дальше по ESR-D5 это `fatal:` в stderr и код выхода.
*
* Проверка и укладка — под ОДНИМ захватом секции. Продюсер здесь один, поэтому гонки
* «проверил — положил» нет и по построению; один захват выбран затем, что число непрочитанных
* строк, попадающее в текст маркера, обязано быть тем самым, по которому принято решение.
*******************************************************************************}
function pushStdinLine(const aText: string): Boolean;
var
    unread: Integer;
begin
    GstdinLock.Enter;
    try
        unread := GstdinQueue.Count;
        Result := unread < STDIN_QUEUE_LIMIT;
        if Result then
            GstdinQueue.add(sikLine, aText)
        else
            GstdinQueue.add(sikFatal,
                'stdin queue overflow (' + IntToStr(unread) + ' lines unread)');
    finally
        GstdinLock.Leave;
    end;

    GstdinEvent.SetEvent;
end;

{*******************************************************************************
* markStdinReaderGone — объявить, что читатель уходит из Execute (ESR1.1c, пункт (г) шапки).
*
* Только под секцией: тем же захватом его снимает takeStdinBatch, и это единственное, что даёт
* главному потоку право трактовать «флаг стоит» как «все укладки читателя уже позади».
*******************************************************************************}
procedure markStdinReaderGone;
begin
    GstdinLock.Enter;
    try
        GstdinReaderGone := True;
    finally
        GstdinLock.Leave;
    end;
end;

{*******************************************************************************
* takeStdinBatch — снимок очереди обменом списков.
*
* ESR-D2: под секцией не происходит ничего, кроме обмена двумя ссылками — ни разбора, ни вывода, ни
* Delete(0) по одному элементу. Список, отдаваемый читателю, ОЧИЩАЕТСЯ до входа в секцию: в этот
* момент им владеет только главный поток. Двойная буферизация двумя постоянными объектами — чтобы
* ни один из списков никогда не освобождался и не создавался заново (ESR-D1(а)).
*
* ESR1.1c: ТЕМ ЖЕ ЗАХВАТОМ снимается GstdinReaderGone — признак «читатель ушёл» для сторожа
* главного цикла. Отдельным чтением флага это делать НЕЛЬЗЯ: прочитанный ПОСЛЕ обмена, он ловил бы
* уход, случившийся уже после снимка, и объявлял бы аварией штатный EOF, чей маркер просто попал в
* следующий пакет. Под одним захватом такого разрыва нет по построению — см. пункт (г) шапки.
*******************************************************************************}
procedure takeStdinBatch(out aReaderGone: Boolean);
var
    swap: TStdinQueue;
begin
    GstdinBatch.clear;

    GstdinLock.Enter;
    try
        swap := GstdinBatch;
        GstdinBatch := GstdinQueue;
        GstdinQueue := swap;
        aReaderGone := GstdinReaderGone;
    finally
        GstdinLock.Leave;
    end;
end;

{*******************************************************************************
* stdinCancelReason — отменяет ли ОДИН элемент очереди запуск? ('' — нет.)
*
* Строка отменяет, только если она разобралась настоящим парсером в `stop` или `quit`: слово «stop»
* внутри имени файла в `load` отменой не считается. Маркеры конца ввода и аварии читателя тоже
* отменяют: открывать устройство ради процесса, который сейчас выйдет, незачем (ESR-D4).
*******************************************************************************}
function stdinCancelReason(const aItem: TStdinItem): string;
begin
    case aItem.Kind of
        sikEof:
            Result := 'eof';

        sikFatal:
            Result := 'fatal';

    else
        Result := '';
        if aItem.Parse = slpCommand then
        begin
            if aItem.Cmd.CmdType = gctStop then
                Result := 'stop'
            else if aItem.Cmd.CmdType = gctQuit then
                Result := 'quit';
        end;
    end;
end;

{*******************************************************************************
* stdinCancellingCommandAfter — заглядывание вперёд (ESR-D3; продолжение ESC2.1/ESC-D1, F-0042).
*
* Лежит ли ПОСЛЕ текущей команды та, что отменяет запуск? Возвращает причину ('stop' / 'quit' /
* 'eof' / 'fatal') или пустую строку.
*
* СТРОГО ПОСЛЕ ТЕКУЩЕЙ — и это не гигиена, а контракт трубы QA-I51 (F-0048): труба — лента времени,
* `stop` гасит только УЖЕ идущее воспроизведение и никакой памяти о себе не оставляет. Поэтому
* пачка `load`+`start`+`stop` не открывает устройство вовсе, а `load`+`stop`+`start` ОБЯЗАНА
* заиграть: стоп там холостой. Три случая T-70 — это три взаимоисключающие проверки именно данной
* формулировки (`load+start+stop`, `load+start+quit`, `load+stop+start`); красный любого из них
* означает ошибку здесь, а не в тесте.
*
* ГДЕ СМОТРИМ, В ПОРЯДКЕ ЛЕНТЫ. (1) Хвост уже вычерпанного пакета за индексом текущей команды.
* (2) Снимок разделяемой очереди — то, что читатель успел положить, пока главный поток занят.
* Оба источника лежат СТРОГО ПОЗЖЕ текущей команды, и это следует из устройства обмена, а не из
* аккуратности: takeStdinBatch забирает очередь ЦЕЛИКОМ, поэтому пакет — всегда префикс ленты, а в
* разделяемой очереди остаётся только то, что пришло после ВСЕГО пакета. Команда, записанная
* раньше текущей, к этому моменту либо уже исполнена, либо стоит в пакете ДО индекса — и в обоих
* случаях сюда не попадает.
*
* НИЧЕГО НЕ ПОТРЕБЛЯЕТСЯ (ESC-D5). Ни хвост пакета, ни очередь не сдвигаются: отменяется ровно один
* запуск, а сам `stop`/`quit` исполняется своим чередом и отвечает как обычно; маркер EOF или
* fatal тоже остаётся на месте, и выход по нему делает главный цикл, когда до него дойдёт.
*
* ОТКУДА ЗНАНИЕ ПРО «ПАЧКУ ОДНИМ ЧТЕНИЕМ» (F-0038/QA-I45, ESC-D1). До ESR1.1b заглядывание делала
* bufferedStdinCancellingCommand — по текстовому буферу TextRec(Input) главного потока, не двигая
* BufPos (отсюда и ESC-D5): ReadLn в FPC читает не построчно, а блоками до TextRecBufSize (256 байт
* — около пяти управляющих команд), поэтому посланная вплотную пачка попадала в буфер ОДНИМ чтением
* и была видна целиком. Тот же блочный ReadLn теперь стоит в
* потоке-читателе: та же пачка тем же одним чтением превращается в несколько элементов очереди —
* видно ровно столько же, сколько раньше. Разница в том, что теперь труба не молчит, пока главный
* поток открывает устройство: это и есть окно ESR-D4.
*
* ПОВТОРНЫЙ РАЗБОР — ЧЕСТНО. По хвосту пакета команды уже разобраны (ESR-D2, parseLines). Строки из
* снимка очереди разбираются здесь ВТОРОЙ раз: их разберут ещё раз, когда до них дойдёт главный
* цикл. Это единственное место повторного разбора, и касается оно только тех строк, что пришли ВО
* ВРЕМЯ старта, — единицы. Буфер целиком на каждом старте здесь не перебирается.
*******************************************************************************}
function stdinCancellingCommandAfter(aIndex: Integer): string;
var
    i: Integer;
    item: TStdinItem;
    pending: TStdinItems;
    cmd: TGnauralCommand;
    line: string;
begin
    Result := '';

    // (1) хвост уже вычерпанного пакета — строго ПОСЛЕ текущей команды. Всё, что стоит ДО неё,
    // здесь недостижимо по построению: цикл начинается с aIndex + 1.
    for i := aIndex + 1 to GstdinBatch.Count - 1 do
    begin
        Result := stdinCancelReason(GstdinBatch.get(i));
        if Result <> '' then
            Exit;
    end;

    // (2) снимок разделяемой очереди: под секцией — только копирование.
    GstdinLock.Enter;
    try
        GstdinQueue.snapshotTo(pending);
    finally
        GstdinLock.Leave;
    end;

    for i := 0 to High(pending) do
    begin
        item := pending[i];
        if item.Kind = sikLine then
        begin
            line := Trim(item.Text);
            if (line <> '') and parseGnauralCommand(line, cmd)
                and (cmd.CmdType <> gctUnknown) then
            begin
                item.Parse := slpCommand;
                item.Cmd := cmd;
            end;
        end;

        Result := stdinCancelReason(item);
        if Result <> '' then
            Exit;
    end;
end;

{*******************************************************************************
* waitStartCancelGrace — ЯВНАЯ ПАУЗА ПЕРЕД ОТКРЫТИЕМ УСТРОЙСТВА (ESR1.2, надстройка ESR-D4).
*
* Зовётся из главного потока, ТОЛЬКО из ветки gctStart и ТОЛЬКО когда START_CANCEL_GRACE_MS > 0.
* При умолчании 0 ветка не берётся вовсе — поведение ESR1.1b сохраняется буквально.
*
* ЖДЁМ ПОЛНЫЕ N, А НЕ «ДО ПЕРВОГО СОБЫТИЯ». Ранний выход по первому сигналу выглядит дешевле, но
* делает ширину полосы СЛУЧАЙНОЙ: событие взводит ЛЮБАЯ строка, в том числе не отменяющая (`seek`,
* `set_volume`, `mute_voice`), и после неё полоса схлопнулась бы до момента её прихода. Тогда
* «полоса = N + окно» перестало бы быть утверждением, а замер обеих сторон (ESR3.1) мерил бы фазу
* чужих команд вместо ширины полосы. Поэтому пауза длится ровно N мс по часам, а событие внутри неё
* только ЗАПОМИНАЕТСЯ.
*
* ЗАЧЕМ ВОЗВРАЩАТЬ СЪЕДЕННЫЙ СИГНАЛ — НЕСУЩАЯ ДЕТАЛЬ. GstdinEvent — событие с АВТОСБРОСОМ:
* WaitFor, вернувший wrSignaled, ЗАБРАЛ пробуждение себе. Сама строка никуда не делась, она лежит в
* очереди, но будить главный цикл больше некому. А после отмены старта устройство закрыто, и цикл
* ждёт High(Cardinal). То есть `stop`, пришедший в паузу, ОТМЕНИЛ бы запуск (шаг (3) видит его в
* снимке очереди) — и остался бы без своего ack до следующей команды, а молча умерший читатель не
* был бы замечен сторожем НИКОГДА. Поэтому съеденный сигнал возвращается: SetEvent один раз, на
* выходе из паузы.
*
* ПОЧЕМУ SetEvent НЕ СРАЗУ, ВНУТРИ ЦИКЛА. Взведённое событие делает следующий WaitFor мгновенным:
* цикл стал бы горячим на весь остаток N — ровно та трата, ради ухода от которой заведён
* поток-читатель (F-0047). Возврат один и в конце; главный цикл всё равно вычерпывает очередь
* ЦЕЛИКОМ одним обменом (takeStdinBatch), поэтому одного пробуждения хватает на любое число строк.
* Число проходов цикла ограничено числом РЕАЛЬНО пришедших строк, а не временем.
*
* ЧАСЫ — SysUtils.GetTickCount64, И КВАЛИФИКАЦИЯ ОБЯЗАТЕЛЬНА. Windows объявляет своё имя
* GetTickCount64, а юниты секции implementation (там Windows) ищутся РАНЬШЕ интерфейсных (там
* SysUtils): неквалифицированное имя ушло бы в kernel32. Проверено компилятором — без квалификации
* исчезает подсказка «Unit "windows" not used», то есть побеждает именно Windows; у соседнего
* GetEnvironmentVariable то же самое видно как ошибка «Wrong number of parameters» (ascdef.inc).
* Счёт по SysUtils оставляет верным ESR-D6: из Windows в этом файле по-прежнему зовётся РОВНО ОДИН
* GetFileType.
*******************************************************************************}
procedure waitStartCancelGrace;
var
    deadline: QWord;
    leftMs: Int64;
    signalled: Boolean;
begin
    signalled := False;
    deadline := SysUtils.GetTickCount64 + QWord(START_CANCEL_GRACE_MS);

    repeat
        leftMs := Int64(deadline) - Int64(SysUtils.GetTickCount64);
        if leftMs <= 0 then
            Break;

        if GstdinEvent.WaitFor(Cardinal(leftMs)) = wrSignaled then
            signalled := True;
    until False;

    if signalled then
        GstdinEvent.SetEvent;
end;

{*******************************************************************************
* TStdinReader.Execute
*******************************************************************************}
procedure TStdinReader.Execute;
var
    line: string;
begin
    // ESR-D1: кодовая страница у TextRec этого потока СВОЯ — см. шапку раздела.
    SetTextCodePage(Input, CP_UTF8);

    try
        try
            // Читатель не завершается сам: ни Terminate, ни WaitFor к нему не применяет никто
            // (ESR-D1(а)). Выйти он может только по закрытию трубы или по ветке except ниже —
            // иначе вместе с ним пропал бы его собственный 256-байтовый буфер (QA-I45).
            while True do
            begin
                // Здесь и стоит ожидание, ради которого заведён поток. Eof(Input) при пустом буфере
                // сам дочитывает его через InOutFunc (rtl/inc/text.inc) — то есть блокирует до
                // первого байта — и возвращает True на закрытой трубе. Байт #26 концом ввода
                // больше не считается: CtrlZMarksEOF снят в runServer ДО старта читателя (ESR-D1).
                if EOF(Input) then
                begin
                    pushStdinItem(sikEof, '');
                    Break;
                end;

                ReadLn(Input, line);
                // ESR-D2, потолок очереди. False = очередь переполнена, маркер sikFatal уже лёг
                // вместо строки; читать дальше не для кого.
                if not pushStdinLine(line) then
                    Break;

                {$IFDEF GNAURAL_STDIN_FATAL_PROBE}
                // ЛЕСА VERIFY ESR1.1c — В БОЕВОЙ СБОРКЕ НЕ КОМПИЛИРУЮТСЯ (define задаётся только
                // отдельной сборкой пробного exe, со СВОИМ -FU: общий каталог dcu травит сборки с
                // разными define в обе стороны, F-0060). Искусственный обрыв читателя проверяет
                // ВЕСЬ путь ESR-D5: except -> sikFatal -> 'fatal:' в stderr -> код выхода <> 0 ->
                // emitError сессии. Бросается ПОСЛЕ укладки строки намеренно: тогда в одном пакете
                // оказываются и доставленная команда, и маркер, и проверка заодно показывает, что
                // порядок соблюдён (QA-I45: доставленная команда обязана быть исполнена), а не
                // потерян вместе с аварией.
                raise Exception.Create('GNAURAL_STDIN_FATAL_PROBE: simulated reader failure');
                {$ENDIF}

                {$IFDEF GNAURAL_STDIN_WATCHDOG_PROBE}
                // ЛЕСА VERIFY ESR1.1c — В БОЕВОЙ СБОРКЕ НЕ КОМПИЛИРУЮТСЯ. Читатель уходит МОЛЧА:
                // без маркера, но через finally, то есть флаг GstdinReaderGone ставится и событие
                // взводится — ровно то состояние, ради которого заведён сторож. Боевым кодом его не
                // смоделировать (except всегда кладёт маркер), и без этих лесов сторож остался бы
                // непроверенным.
                Exit;
                {$ENDIF}
            end;
        except
            // ESR-D1(б): молча умереть читатель права не имеет.
            on E: Exception do
                pushStdinItem(sikFatal, E.ClassName + ': ' + E.Message);
        end;
    finally
        // ESR1.1c, пункт (г) шапки: СНАЧАЛА флаг «читатель ушёл», ПОТОМ пробуждение. Обратный
        // порядок стоил бы сторожу его единственного шанса: у холостого движка это пробуждение
        // одно, и на нём флаг обязан уже стоять. Разбудить главный поток нужно при ЛЮБОМ исходе —
        // в том числе если не удалась сама укладка маркера выше, — поэтому SetEvent стоит под
        // своим finally и не зависит от того, чем кончился захват секции во флаге.
        try
            markStdinReaderGone;
        finally
            GstdinEvent.SetEvent;
        end;
    end;
end;

{*******************************************************************************
* startStdinReader — поднять читателя, один раз за процесс.
*
* ПОРЯДОК. Зовётся из runServer ДО события server_ready: команда, записанная управляющей
* стороной сразу вслед за этим событием, обязана быть прочитана (T-105 «канарейка транспорта»,
* T-64 «пачка целиком»). На порядок вывода это не влияет — читатель не пишет в stdout вовсе
* (ESR-D1(в)), поэтому обогнать server_ready в ленте он не может.
*******************************************************************************}
procedure startStdinReader;
begin
    if GstdinReader <> nil then
        Exit;

    GstdinLock := TCriticalSection.Create;

    // Событие с АВТОСБРОСОМ (как ready у TSegmentBuffer). Ручной сброс потребовал бы
    // ResetEvent перед вычерпыванием, и строка, положенная читателем МЕЖДУ сбросом и снимком,
    // теряла бы своё пробуждение — на холостом движке цикл ждёт бесконечно, и потеря была бы
    // вечной. При автосбросе SetEvent, случившийся пока главный поток разбирает снимок, остаётся
    // взведённым, и следующий WaitFor вернётся сразу: лишний холостой проход возможен, потерянная
    // строка — нет. Цена лишнего прохода — один обмен пустыми списками.
    GstdinEvent := TEvent.Create(nil, False, False, '');

    GstdinQueue := TStdinQueue.Create;
    GstdinBatch := TStdinQueue.Create;

    GstdinReader := TStdinReader.Create(True);
    // ESR-D1(а): поток переживает главный цикл; его никто не ждёт и никто не освобождает.
    GstdinReader.FreeOnTerminate := False;
    GstdinReader.Start;
end;

{*******************************************************************************
* stdinKindName — ЧЕМ ОКАЗАЛСЯ stdin этого процесса (ESR-D5, поле server_ready.stdin).
*
* ЗАЧЕМ. Продуктовый код поднимает движок ровно одним способом — Bun.spawn со stdin: "pipe"
* (gnaural-session.ts, ensureProcess), — и весь путь ввода рассчитан на трубу. Смени bun тип или
* семантику этой трубы, единственным симптомом стало бы «Пуск ничего не делает». Движок объявляет
* то, что видит своими глазами, а канарейка ESR-D10 это утверждает: без объявления утверждать
* было бы нечего.
*
* ГРАНИЦЫ. GetFileType — одна документированная функция kernel32 и единственный вызов Windows,
* оставшийся в этом файле. NtQueryInformationFile(FileModeInformation), которым можно было бы
* узнать ещё и режим синхронности handle, в объём ESR-D5 НЕ входит: недокументированную функцию
* незачем звать, пока никто не читает и не утверждает её ответ. Под не-Windows возвращается
* 'unknown' — поле остаётся в контракте и не начинает врать.
*******************************************************************************}
function stdinKindName: string;
{$IFDEF WINDOWS}
var
    fileType: DWORD;
{$ENDIF}
begin
{$IFDEF WINDOWS}
    fileType := GetFileType(GetStdHandle(STD_INPUT_HANDLE));
    case fileType of
        FILE_TYPE_PIPE:
            Result := 'pipe';

        FILE_TYPE_DISK:
            Result := 'disk';

        FILE_TYPE_CHAR:
            Result := 'char';
    else
        // FILE_TYPE_UNKNOWN, а также ошибка самой GetFileType (она тоже отвечает 0).
        Result := 'unknown';
    end;
{$ELSE}
    Result := 'unknown';
{$ENDIF}
end;

{*******************************************************************************
* applyStartCancelGraceOverride — ручка замера GNAURAL_START_CANCEL_GRACE_MS (ESR1.2).
*
* Зовётся ОДИН раз, в начале runServer: значение обязано быть готово и раньше первого `start`, и
* раньше server_ready, который его печатает. Зачем ручка вообще и почему именно окружение —
* у START_CANCEL_GRACE_MS.
*
* МУСОР НЕ ВАЛИТ ПРОЦЕСС. Не число, отрицательное, пустая строка, переменной нет вовсе — во всех
* случаях остаётся умолчание исходника. Отказ на старте был бы хуже молчаливого нуля: движок
* поднимает приложение, а не человек в консоли, и «не запустился из-за переменной окружения» дошло
* бы до пользователя как «Пуск ничего не делает». Что значение ПРИНЯТО, узнают не отсюда, а из
* server_ready — там оно печатается, и проба на него смотрит.
*
* Квалификация SysUtils. обязательна — см. waitStartCancelGrace: Windows объявляет своё
* GetEnvironmentVariable(PAnsiChar;PAnsiChar;LongWord) и ищется раньше.
*******************************************************************************}
procedure applyStartCancelGraceOverride;
var
    raw: string;
    value: Integer;
begin
    raw := Trim(SysUtils.GetEnvironmentVariable('GNAURAL_START_CANCEL_GRACE_MS'));
    if raw = '' then
        Exit;

    if TryStrToInt(raw, value) and (value >= 0) then
        START_CANCEL_GRACE_MS := value;
end;

{ TGnauralApp }

constructor TGnauralApp.Create;
begin
    inherited Create;
    Fschedule := nil;
    Fsynth := nil;
    FaudioOutput := nil;
    FloadedFileName := '';
    FlastProgressPos := -1;
    FprogressIntervalSec := PROGRESS_MAX_INTERVAL_SEC;
    FoutputFileName := '';
    FrangeMode := False;
    FrangeStartSec := 0;
    FrangeEndSec := 0;
end;

destructor TGnauralApp.Destroy;
begin
    stopPlayback(False);
    FreeAndNil(Fsynth);
    FreeAndNil(Fschedule);
    inherited Destroy;
end;

{*******************************************************************************
* clearLoadedSchedule
*******************************************************************************}
procedure TGnauralApp.clearLoadedSchedule;
begin
    stopPlayback(False);
    FreeAndNil(Fsynth);
    FreeAndNil(Fschedule);
    FloadedFileName := '';
    FlastProgressPos := -1;
end;

{*******************************************************************************
* rebuildSynth
*******************************************************************************}
procedure TGnauralApp.rebuildSynth;
begin
    stopPlayback(False);
    FreeAndNil(Fsynth);

    if Fschedule = nil then
        Exit;

    // EPM-D4: a render to a file (-o) never changes a mute — a muted PCM voice is not loaded at all;
    // the live engine (--server, playback without -o) unmutes on the fly (gctMuteVoice), so every
    // PCM voice gets its (mapped) samples up front.
    if FoutputFileName <> '' then
        Fsynth := TGnauralSynth.Create(Fschedule, plpSkipMuted)
    else
        Fsynth := TGnauralSynth.Create(Fschedule, plpAllVoices);

    // TP3.1: pick the progress-emit interval for this schedule. TotalTime is ONE loop, so a short
    // loop (e.g. 0.79s) gets a small interval and thus a smooth cursor; a long loop keeps ~1s.
    FprogressIntervalSec := Fschedule.TotalTime / PROGRESS_UPDATES_PER_LOOP;
    if FprogressIntervalSec < PROGRESS_MIN_INTERVAL_SEC then
        FprogressIntervalSec := PROGRESS_MIN_INTERVAL_SEC;
    if FprogressIntervalSec > PROGRESS_MAX_INTERVAL_SEC then
        FprogressIntervalSec := PROGRESS_MAX_INTERVAL_SEC;
end;

{*******************************************************************************
* stopPlayback
*******************************************************************************}
procedure TGnauralApp.stopPlayback(aResetToStart: Boolean);
begin
    if FaudioOutput <> nil then
    begin
        FaudioOutput.stop;
        FreeAndNil(FaudioOutput);
    end;

    FlastProgressPos := -1;

    if aResetToStart and (Fschedule <> nil) then
        rebuildSynth;
end;

{*******************************************************************************
* loadScheduleFile
*******************************************************************************}
procedure TGnauralApp.loadScheduleFile(const aFileName: string);
begin
    clearLoadedSchedule;

    if not FileExists(aFileName) then
        raise Exception.Create('File not found: ' + aFileName);

    Fschedule := TGnauralSchedule.Create;
    Fschedule.loadFromFile(aFileName);
    { NP-D19/NP-D20 (new-project, владелец 2026-09-16): расписания БЕЗ голосов здесь больше нет
      отказа. Именно так выглядит noname после удаления последнего голоса, и по NP-D20 такое
      расписание обязано открываться и играть до остановки — отказ на загрузке делал бы и ворота
      -o (ниже, в run) недостижимыми. Что это ослабляет: файл, который вообще не .gnaural, теперь
      грузится как пустое расписание, а не как ошибка. Если стража нужна обратно, её место — на
      корневом элементе документа (<gnaural>), а не на числе голосов. }

    FloadedFileName := ExpandFileName(aFileName);
    rebuildSynth;
end;

{*******************************************************************************
* dumpSchedule
*******************************************************************************}
procedure TGnauralApp.dumpSchedule;
begin
    if Fschedule = nil then
        raise Exception.Create('No schedule loaded.');

    writeStdoutLine(Fschedule.scheduleToJson);
end;

{*******************************************************************************
* emitLoadedEvent
*******************************************************************************}
procedure TGnauralApp.emitLoadedEvent;
begin
    if Fschedule = nil then
        Exit;

    writeStdoutLine('{"event":"loaded"' +
        ',"file":"' + jsonEscape(FloadedFileName) + '"' +
        ',"title":"' + jsonEscape(Fschedule.Title) + '"' +
        ',"duration":' + jsonLogFloat3(Fschedule.TotalTime) +
        ',"loops":' + IntToStr(Fschedule.LoopCount) +
        ',"voices":' + IntToStr(Fschedule.VoiceCount) +
        ',"schedule":' + Fschedule.scheduleToJson +
        '}');
end;

    {*******************************************************************************
    * emitPlaybackProgressEvent
    *******************************************************************************}
    procedure TGnauralApp.emitPlaybackProgressEvent(aPositionSec: Double; aLoop: Integer);
    begin
        writeStdoutLine('{"event":"playback_progress"' +
        ',"pos":' + jsonLogFloat3(aPositionSec) +
        ',"loop":' + IntToStr(aLoop) +
        '}');
    end;

{*******************************************************************************
* emitPlaybackCompletedEvent
*******************************************************************************}
procedure TGnauralApp.emitPlaybackCompletedEvent;
begin
    writeStdoutLine('{"event":"playback_completed"}');
end;

{*******************************************************************************
* printUsage
*******************************************************************************}
procedure TGnauralApp.printUsage;
begin
    WriteLn('Usage: gnaural <file.gnaural> [options]');
    WriteLn;
    WriteLn('  Plays a binaural beat composition from a .gnaural XML file.');
    WriteLn('  Requires the PortAudio library (next to the program or installed) unless using offline output.');
    WriteLn;
    WriteLn('Options:');
    WriteLn('  -o <file.wav|file.flac>  Render to WAV or FLAC (offline, no audio device needed)');
    WriteLn('  --range <startSec> <endSec>  With -o <file.wav>: render ONLY that time window,');
    WriteLn('                 byte-identical to the same slice of a full render (for splicing).');
    WriteLn('                 Prints the actual window: "Range: firstFrame=N frameCount=M".');
    WriteLn('                 Exit code 2 = this schedule does not support ranged rendering.');
    WriteLn('  --fallback-duration <sec>  With -o: how long to render a schedule that has NO');
    WriteLn('                 duration of its own (no voice with an entry longer than zero).');
    WriteLn('                 Such a schedule plays until stopped, so an offline render needs');
    WriteLn('                 a length; without this flag -o refuses instead of writing silence.');
    WriteLn('                 Ignored (with a warning) when the schedule does have a duration.');
    WriteLn('  --convert-audio <input> <output>  Convert a source audio file to WAV or FLAC');
    WriteLn('  --dump-schedule <file.gnaural>  Dump calibrated schedule JSON to stdout');
    WriteLn('  --validate-strict <file>        Strict check (entrycount, entry values); JSON to stdout');
    WriteLn('  --server       Start persistent Bun-controlled server mode');
    WriteLn;
    WriteLn('Examples:');
    WriteLn('  gnaural alert.gnaural');
    WriteLn('  gnaural alert.gnaural -o output.wav');
    WriteLn('  gnaural alert.gnaural -o output.flac');
    WriteLn('  gnaural one-point.gnaural -o output.wav --fallback-duration 600');
    WriteLn('  gnaural --convert-audio voice.flac voice.wav');
    WriteLn('  gnaural --dump-schedule alert.gnaural');
    WriteLn('  gnaural --server');
end;

{*******************************************************************************
* printRenderStats (EPM-D6, engine-pcm-memory) — the last line of a render to a file:
*   Render stats: peakPrivateBytes=<n> pcm=mapped:<a>,copied:<b>,skipped:<c>
* The process measures its own peak of private memory (commit) — a poll from outside misses
* short processes — and says how its PCM voices got their samples. The server reads it into
* the single render pass's trace line (EPM2.1); peakPrivateBytes=-1 where the OS cannot say.
*******************************************************************************}
procedure TGnauralApp.printRenderStats;
begin
    stdoutLine('Render stats: peakPrivateBytes=' + IntToStr(processPeakPrivateBytes) +
            ' pcm=mapped:' + IntToStr(Fsynth.PcmMappedCount) +
            ',copied:' + IntToStr(Fsynth.PcmCopiedCount) +
            ',skipped:' + IntToStr(Fsynth.PcmSkippedCount));
end;

{*******************************************************************************
* printInfo
*******************************************************************************}
procedure TGnauralApp.printInfo;
var
    i: Integer;
    voice: TVoice;
    typeNames: array[TVoiceType] of string;
    mins, secs: Integer;
    line: string;
begin
    typeNames[vtBinaural]    := 'Binaural';
    typeNames[vtPinkNoise]   := 'PinkNoise';
    typeNames[vtPCM]         := 'PCM';
    typeNames[vtIsoPulse]    := 'IsoPulse';
    typeNames[vtIsoPulseAlt] := 'IsoPulseAlt';
    typeNames[vtWaterdrops]  := 'Waterdrops';
    typeNames[vtRain]        := 'Rain';
    typeNames[vtSam]         := 'SAM';
    typeNames[vtNoise]       := 'Noise';

    mins := Trunc(Fschedule.TotalTime) div 60;
    secs := Trunc(Fschedule.TotalTime) mod 60;

    // SLW-D7: in a render to a file the pulse is running — whole lines through the one writer.
    stdoutLine('Title:    ' + Fschedule.Title);
    stdoutLine('Author:   ' + Fschedule.Author);
    stdoutLine('Duration: ' + IntToStr(mins) + 'm ' + IntToStr(secs) + 's  (' +
        IntToStr(Fschedule.LoopCount) + ' loop(s))');
    stdoutLine('Voices:   ' + IntToStr(Fschedule.VoiceCount));

    for i := 0 to Fschedule.VoiceCount - 1 do
    begin
        voice := Fschedule.getVoice(i);
        line := '  [' + IntToStr(i) + '] ' + typeNames[voice.VoiceType];
        line := line + '  entries=' + IntToStr(voice.EntryCount);
        if voice.Mute then line := line + '  MUTED';
        if voice.Mono then line := line + '  mono';
        if voice.Description <> '' then line := line + '  "' + voice.Description + '"';
        stdoutLine(line);
        if (voice.VoiceType = vtPCM) and (voice.AudioFilePath = '') then
            WriteLn(ErrOutput, '  WARNING: PCM voice has no audio file; will be silent');
    end;
    stdoutLine('');
end;

{*******************************************************************************
* startAudioOutput — открыть устройство и сразу запустить.
*
* После ESR1.1b это путь ТОЛЬКО НЕсерверного режима (run): там читать нечего и отменять некому.
* В серверном режиме между открытием и запуском стоит окно отмены, поэтому ветка gctStart делает
* эти два шага сама и раздельно (ESR-D4) — общей процедуры на оба режима больше нет намеренно.
*******************************************************************************}
procedure TGnauralApp.startAudioOutput;
begin
    FreeAndNil(FaudioOutput);
    FaudioOutput := TAudioOutput.Create(Fsynth);
    try
        FaudioOutput.start;
    except
        FreeAndNil(FaudioOutput);
        raise;
    end;
end;

{*******************************************************************************
* runServer — командный цикл серверного режима. Результат — КОД ВЫХОДА ПРОЦЕССА (ESR-D5).
*
* 0 — штатный конец: `quit` или EOF (управляющая сторона закрыла трубу).
* SERVER_EXIT_STDIN_FATAL — авария пути ввода: ошибка чтения не-EOF, переполнение очереди, молча
* умерший читатель. Строка `fatal:` при этом уже ушла в stderr — там её и увидит тот, кто должен.
*******************************************************************************}
function TGnauralApp.runServer: Integer;
var
    i: Integer;
    item: TStdinItem;
    stopLoop: Boolean;
    // ESR1.1c: снят ТЕМ ЖЕ захватом секции, что и пакет (см. takeStdinBatch).
    readerGone: Boolean;
    waitMs: Cardinal;
    positionSec: Double;
begin
    Result := 0;

    // ESR1.2: ручка замера читается ОДИН раз и здесь — до первого `start` и до server_ready,
    // который печатает принятое значение.
    applyStartCancelGraceOverride;

    // ESR-D1: труба команд — НЕ текстовый файл DOS. Под Windows System объявляет CtrlZMarksEOF
    // равным true (rtl/win/syswinh.inc, ~47), и тогда байт #26 считается концом ввода — и в Eof, и
    // в fpc_ReadLn_End (rtl/inc/text.inc, ~458 и ~1615). В самом JSON управляющей команды такой
    // байт встретиться не может, но имя файла в `load` идёт тем же потоком, и один #26 закрыл бы
    // движку ввод НАВСЕГДА — без ошибки, без события, молча. Переменная глобальная (типизованная
    // константа System, то есть обычная переменная в памяти) и НЕ threadvar, поэтому снимается
    // здесь, в главном потоке, и ДО startStdinReader: читают её Eof/ReadLn уже в потоке-читателе.
    CtrlZMarksEOF := False;

    // ESR-D1/ESR-D2: ввод отдан отдельному потоку. Читатель поднимается ДО server_ready — см.
    // startStdinReader.
    startStdinReader;

    // ESR-D5: движок объявляет, ЧЕМ оказался его stdin. Лишнее поле безопасно — сессия узнаёт это
    // событие по одному лишь `event` (isServerReadyEvent, gnaural-session.ts ~240).
    //
    // ESR1.2: рядом объявляется ПРИНЯТАЯ ширина явной паузы отмены (startCancelGraceMs, число).
    // Без неё проба не может отличить «движок ждал 100 мс» от «переменная окружения не дошла» и
    // записала бы в evidence замер не о том; поэтому проба на это поле смотрит и падает, если оно
    // разошлось с заказанным.
    writeStdoutLine('{"event":"server_ready","stdin":"' + jsonEscape(stdinKindName)
        + '","startCancelGraceMs":' + IntToStr(START_CANCEL_GRACE_MS) + '}');

    while True do
    begin
        if (FaudioOutput <> nil) and (Fsynth <> nil) and Fsynth.isCompleted then
        begin
            stopPlayback(True);
            emitPlaybackCompletedEvent;
        end;

        if (FaudioOutput <> nil) and (Fsynth <> nil) and (not Fsynth.isPaused) then
        begin
            positionSec := Fsynth.getPlaybackPosition;
            // TP3.1: emit on the first tick, on a loop wrap (position dropped back near 0), or once
            // the position has advanced by the adaptive interval — not only on whole-second changes.
            if (FlastProgressPos < 0) or (positionSec < FlastProgressPos)
               or (positionSec - FlastProgressPos >= FprogressIntervalSec) then
            begin
                FlastProgressPos := positionSec;
                emitPlaybackProgressEvent(positionSec, Fsynth.getCurrentLoop);
            end;
        end;

        // ESR-D2: цикл ЖДЁТ событие читателя, а не опрашивает трубу. Пока устройство открыто, срок
        // ожидания — тик прогресса; когда не играет ничего, просыпаться незачем вовсе, и цикл спит
        // до первой команды (холостой движок просыпается 0 раз в секунду вместо 10).
        // High(Cardinal) — то же самое, что INFINITE, но без Windows (ESR-D6; так же ждёт
        // TSegmentWorker в GnauralSynth.pas).
        if FaudioOutput <> nil then
            waitMs := PROGRESS_TICK_MS
        else
            waitMs := High(Cardinal);

        GstdinEvent.WaitFor(waitMs);

        // ESR-D2: ОДИН проход по снимку — и обратно наверх, к проверке завершения и прогрессу.
        // Внутреннего «пока очередь не пуста» здесь нет намеренно: плотная пачка команд иначе
        // голодила бы playback_completed.
        takeStdinBatch(readerGone);

        // ESR-D2: разбор — ЗДЕСЬ и один раз на строку. Дальше по пакету ходят уже с готовыми
        // TGnauralCommand: и исполнение, и заглядывание вперёд (ESR-D3), которому иначе пришлось
        // бы разбирать JSON заново на каждом `start`.
        GstdinBatch.parseLines;

        stopLoop := False;
        for i := 0 to GstdinBatch.Count - 1 do
        begin
            item := GstdinBatch.get(i);
            case item.Kind of
                sikLine:
                    stopLoop := execStdinCommand(i);

                sikEof:
                begin
                    // Как и до ESR1.1a: труба закрыта — гасим воспроизведение и выходим с кодом 0.
                    stopPlayback(False);
                    stopLoop := True;
                end;

                sikFatal:
                begin
                    // ESR-D5: нежурнальный stderr доходит до emitError сервера, а код выхода —
                    // до того, кто запускал процесс. Оба адресата нужны: приложение показывает
                    // сообщение, скрипт видит ненулевой код.
                    writeStderrFatalLine(item.Text);
                    stopPlayback(False);
                    Result := SERVER_EXIT_STDIN_FATAL;
                    stopLoop := True;
                end;
            end;

            // quit / EOF / fatal обрывают и проход тоже: строки, записанные ЗА ними, не
            // исполняются — ровно как до ESR1.1a, где Break из цикла оставлял их непрочитанными.
            if stopLoop then
                Break;
        end;

        if stopLoop then
            Break;

        // ESR-D2, СТОРОЖ ЗА МОЛЧА УМЕРШИМ ЧИТАТЕЛЕМ. Читатель ушёл, а маркера EOF/fatal в ленте не
        // было — значит его укладка не состоялась. Ждать дальше нечего и некого: команд больше не
        // будет, а у холостого движка ожидание бесконечно, и это молчание стало бы вечным.
        //
        // ПОЧЕМУ ПРИ КАЖДОМ ПРОБУЖДЕНИИ, А НЕ «ПО ТАЙМАУТУ», как сказано в ESR-D2. Пока устройство
        // закрыто, таймаута НЕТ вовсе — цикл ждёт High(Cardinal), и умерший читатель будит его
        // через свой finally РОВНО ОДИН РАЗ. Проверка «по таймауту» на этом единственном
        // пробуждении не выполнилась бы ни разу, и сторож стерёг бы только играющий движок — то
        // есть ровно не тот случай. «При каждом пробуждении» — надмножество, стоящее одно чтение
        // Boolean под уже взятой секцией.
        //
        // Признак — GstdinReaderGone, а не TThread.Finished: тот выставляется уже ПОСЛЕ
        // пробуждения (пункт (г) шапки раздела «ЧИТАТЕЛЬ STDIN»).
        if readerGone then
        begin
            writeStderrFatalLine('stdin reader thread exited without EOF/fatal marker');
            stopPlayback(False);
            Result := SERVER_EXIT_STDIN_FATAL;
            Break;
        end;
    end;
end;

{*******************************************************************************
* execStdinCommand — исполнить ОДИН элемент вычерпанного пакета stdin, по индексу в нём.
*
* Результат: True — движку велено завершиться (quit); до ESR1.1a на этом месте стоял Break из
* командного цикла.
*
* ПОЧЕМУ ИНДЕКС, А НЕ СТРОКА. Заглядывание вперёд (ESR-D3) обязано видеть границу «текущая
* команда»: всё, что ДО неё, не рассматривается никогда (QA-I51). Строка своего места в пакете не
* знает, индекс — знает.
*
* Разбор сюда уже НЕ входит: строка превращена в TGnauralCommand один раз, при вычерпывании
* (ESR-D2, TStdinQueue.parseLines). Весь вывод — из главного потока (ESR-D1(в)).
*******************************************************************************}
function TGnauralApp.execStdinCommand(aIndex: Integer): Boolean;
var
    cmd: TGnauralCommand;
    item: TStdinItem;
    cancelReason: string;
begin
    Result := False;

    item := GstdinBatch.get(aIndex);

    // Пустая строка: ни ответа, ни действия — как и до ESR1.1b.
    if item.Parse = slpBlank then
        Exit;

    if item.Parse <> slpCommand then
    begin
        writeStdoutLine(makeGnauralAck('unknown', False,
            'Unknown or malformed command'));
        Exit;
    end;

    cmd := item.Cmd;

    try
        case cmd.CmdType of
            gctLoad:
            begin
                loadScheduleFile(cmd.FileName);
                emitLoadedEvent;
                emitCommandAck(gctLoad, True);
            end;

            gctStart:
            begin
                // Охранники — ПЕРВЫМИ: «No schedule loaded» и «Already running» суть ответы на
                // неверный вызов, и отмена их не подменяет (T-70, случай «Already running»:
                // повторный старт обязан получить свой ok:false, а не тишину).
                if Fschedule = nil then
                    raise Exception.Create('No schedule loaded.');
                if FaudioOutput <> nil then
                    raise Exception.Create('Already running.');

                // ESR-D4. ПОЛОСА ОТМЕНЫ = БЕСПЛАТНОЕ ОКНО ОТКРЫТИЯ УСТРОЙСТВА.
                //
                // (1) заглянуть вперёд — пачка ловится даром, как в ESC2.1;
                // (2) TAudioOutput.Create открывает устройство (измерено 135..190 мс): Pa_Load,
                //     Pa_Initialize, Pa_OpenDefaultStream. Колбэк там лишь РЕГИСТРИРУЕТСЯ; до
                //     Pa_StartStream он не вызывается ни разу, звука нет. Всё это время
                //     поток-читатель наполняет очередь — до ESR1.1a цикл в это окно был слеп, и
                //     именно ради него заведён поток;
                // (3) заглянуть ещё раз: пришли stop/quit/EOF/fatal — освободить устройство и
                //     ответить start_cancelled. Pa_StartStream не звался, колбэк не отработал ни
                //     разу — тишина буквальная, а не «успели закрыть»;
                // (4) иначе — resume, Pa_StartStream, ack.
                //
                // Полоса вышла шириной в это окно, детерминированная, и стоит НОЛЬ миллисекунд
                // задержки запуска. Это пересмотр размена F-0047 (замок QA-I49): там полоса брала
                // ту же ширину из сна опроса на 100 мс, то есть была случайной по фазе.
                //
                // ESR1.2 добавил между (1) и (2) необязательный шаг (1а): явную паузу
                // START_CANCEL_GRACE_MS. При умолчании 0 её нет — всё описанное выше остаётся
                // ровно таким, как на ESR1.1b.
                //
                // Цена, записанная в риски: не-отменяющая команда (seek, mute_voice, set_volume),
                // пришедшая в окно, ждёт его конца — до +190 мс к своей задержке, плюс пауза (1а),
                // если она включена. Запас у сессии большой: SEEK_SETTLE_TIMEOUT_MS = 2000
                // (gnaural-session.ts).
                cancelReason := stdinCancellingCommandAfter(aIndex);
                if cancelReason = '' then
                begin
                    // (1а) ЯВНАЯ ПАУЗА, ESR1.2. Стоит ПОСЛЕ проверки (1) намеренно: `stop`,
                    // приехавший одной пачкой со `start`, отменяет запуск немедленно и задержки
                    // не получает вовсе (T-70, случай `load`+`start`+`stop`). При умолчании 0
                    // ветка не берётся — ни ожидания, ни обращения к событию.
                    if START_CANCEL_GRACE_MS > 0 then
                        waitStartCancelGrace;

                    // Синт нужен уже конструктору: он идёт userData в Pa_OpenDefaultStream.
                    if Fsynth = nil then
                        rebuildSynth;

                    // Шаги (2)–(4) — под ОДНИМ except: открытое, но не запущенное устройство не
                    // имеет права пережить исключение, иначе все следующие `start` будут вечно
                    // отвечать «Already running» на молчащем FaudioOutput. Если бросит сам Create,
                    // присваивания не было и FaudioOutput остался nil — FreeAndNil на нём холост.
                    try
                        // (2) окно открытия устройства.
                        FaudioOutput := TAudioOutput.Create(Fsynth);

                        // (3) то, что приехало, пока устройство открывалось.
                        cancelReason := stdinCancellingCommandAfter(aIndex);

                        // (4) запуск — только если отменять нечем.
                        if cancelReason = '' then
                        begin
                            Fsynth.resume;
                            FlastProgressPos := -1;
                            FaudioOutput.start;
                        end;
                    except
                        FreeAndNil(FaudioOutput);
                        raise;
                    end;
                end;

                if cancelReason <> '' then
                begin
                    // Устройство открыто, но не запущено: Destroy закроет поток и выгрузит
                    // PortAudio. EOF/fatal здесь ТОЛЬКО отменяют старт — сам выход делает главный
                    // цикл, когда дойдёт до маркера: заглядывание ничего не съело (ESC-D5).
                    FreeAndNil(FaudioOutput);
                    emitStartCancelledEvent(cancelReason);
                end
                else
                    emitCommandAck(gctStart, True);
            end;

            gctPause:
            begin
                if (Fsynth = nil) or (FaudioOutput = nil) then
                    raise Exception.Create('Playback is not running.');

                Fsynth.pause;
                emitCommandAck(gctPause, True);
            end;

            gctResume:
            begin
                if (Fsynth = nil) or (FaudioOutput = nil) then
                    raise Exception.Create('Playback is not running.');

                Fsynth.resume;
                emitCommandAck(gctResume, True);
            end;

            gctSeek:
            begin
                if Fsynth = nil then
                    raise Exception.Create('No schedule loaded.');

                Fsynth.seek(cmd.PositionSec);
                FlastProgressPos := cmd.PositionSec;
                emitPlaybackProgressEvent(cmd.PositionSec, Fsynth.getCurrentLoop);
                emitCommandAck(gctSeek, True);
            end;

            gctSetVolume:
            begin
                if Fsynth = nil then
                    raise Exception.Create('No schedule loaded.');

                Fsynth.setMasterVolume(cmd.LeftVolume,
                    cmd.RightVolume);
                emitCommandAck(gctSetVolume, True);
            end;

            gctMuteVoice:
            begin
                if Fschedule = nil then
                    raise Exception.Create('No schedule loaded.');

                if (cmd.VoiceId < 0) or (cmd.VoiceId >= Fschedule.VoiceCount) then
                    raise Exception.CreateFmt('Voice index out of range: %d', [cmd.VoiceId]);

                if Fsynth = nil then
                    rebuildSynth;

                Fschedule.getVoice(cmd.VoiceId).Mute := cmd.Muted;
                Fsynth.muteVoice(cmd.VoiceId, cmd.Muted);
                emitCommandAck(gctMuteVoice, True);
            end;

            gctStop:
            begin
                stopPlayback(True);
                emitCommandAck(gctStop, True);
            end;

            gctEntry:
            begin
                if Fschedule = nil then
                    raise Exception.Create('No schedule loaded.');
                if (cmd.VoiceId < 0) or (cmd.VoiceId >= Fschedule.VoiceCount) then
                    raise Exception.CreateFmt('Voice index out of range: %d', [cmd.VoiceId]);
                if not Fschedule.getVoice(cmd.VoiceId).IsExternalStdin then
                    raise Exception.CreateFmt(
                        'Voice %d is not an external stdin voice', [cmd.VoiceId]);
                if Fsynth = nil then
                    raise Exception.Create('No synth active.');

                Fsynth.pushExternalEntry(
                    cmd.VoiceId,
                    cmd.BaseFreq,
                    cmd.BeatFreq,
                    cmd.VolL,
                    cmd.VolR,
                    cmd.TransitionTimeSec,
                    cmd.DurationSec);
                emitCommandAck(gctEntry, True);
            end;

            gctQuit:
            begin
                stopPlayback(False);
                emitCommandAck(gctQuit, True);
                Result := True;
            end;
        else
            emitCommandAck(gctUnknown, False, 'Unknown command');
        end;
    except
        on E: Exception do
            emitCommandAck(cmd.CmdType, False, E.Message);
    end;
end;

{*******************************************************************************
* IR9.1 — prove bbRandJump equals stepping the generator.
*
* The claim is exactness, and exactness is cheap to check: seed, draw n values one at a time, then
* seed again, jump by n, and compare the next draw. Lives in the exe because that is where the
* generator lives — a reimplementation in the test language would only ever test the reimplementation.
* Prints one line per case and returns non-zero on the first mismatch.
*******************************************************************************}
function TGnauralApp.runRandJumpSelfTest: Integer;
const
    cases: array[0..7] of QWord = (0, 1, 2, 3, 17, 1000, 44100 * 2, 1500 * 44100 * 2);
var
    c, i: Integer;
    rand: TBbRand;
    stepped, jumped: LongInt;
    n: QWord;
begin
    Result := 0;
    for c := 0 to High(cases) do
    begin
        n := cases[c];
        bbSeedRand(rand, BB_RAND_SEED_1, BB_RAND_SEED_2);
        for i := 1 to n do
            bbRand(rand);
        stepped := bbRand(rand);

        bbSeedRand(rand, BB_RAND_SEED_1, BB_RAND_SEED_2);
        bbRandJump(rand, n);
        jumped := bbRand(rand);

        if stepped = jumped then
            WriteLn('rand-jump n=', n, ' OK')
        else
        begin
            WriteLn(ErrOutput, 'rand-jump n=', n, ' MISMATCH stepped=', stepped, ' jumped=', jumped);
            Result := 1;
            Exit;
        end;
    end;
    WriteLn('rand-jump: all cases match');
end;

{*******************************************************************************
* runLiveUnmuteSelfTest (EPM1.2, EPM-D4) — what gctMuteVoice does to the live engine, without a
* sound device. The schedule is loaded exactly as the live engine loads it (loadScheduleFile ->
* rebuildSynth, no -o: plpAllVoices), one block is synthesized by the real fillBuffer with the voice
* muted as the file says, then muteVoice(voice, False) — the call execStdinCommand makes for
* gctMuteVoice — and the next block. Prints
*   live-unmute: voice=<v> mutedPeak=<p0> unmutedPeak=<p1> sameSynth=TRUE
* (peaks = max |sample| of the block). The voice must be muted in the file; 1 otherwise.
*******************************************************************************}
function TGnauralApp.runLiveUnmuteSelfTest(const aFileName: string; aVoice: Integer): Integer;
const
    BLOCK_FRAMES = 44100;
var
    buf: array of SmallInt;
    synthBefore: TGnauralSynth;
    mutedPeak, unmutedPeak: Integer;

    function blockPeak: Integer;
    var
        k: Integer;
    begin
        FillChar(buf[0], Length(buf) * SizeOf(SmallInt), 0);
        Fsynth.fillBuffer(@buf[0], BLOCK_FRAMES);
        Result := 0;
        for k := 0 to High(buf) do
            if Abs(Integer(buf[k])) > Result then
                Result := Abs(Integer(buf[k]));
    end;

begin
    Result := 1;
    FoutputFileName := '';  // the live engine has no -o
    loadScheduleFile(aFileName);
    if (aVoice < 0) or (aVoice >= Fschedule.VoiceCount) or (not Fschedule.getVoice(aVoice).Mute) then
    begin
        WriteLn(ErrOutput, 'ERROR: --selftest-live-unmute needs a voice muted in the file: ', aVoice);
        Exit;
    end;
    SetLength(buf, BLOCK_FRAMES * 2);
    synthBefore := Fsynth;
    mutedPeak := blockPeak;
    Fsynth.muteVoice(aVoice, False);
    unmutedPeak := blockPeak;
    WriteLn('live-unmute: voice=', aVoice, ' mutedPeak=', mutedPeak, ' unmutedPeak=', unmutedPeak,
            ' sameSynth=', synthBefore = Fsynth);
    Result := 0;
end;

function TGnauralApp.run: Integer;
var
    i: Integer;
    arg: string;
    fileName: string;
    convertMode: Boolean;
    serverMode: Boolean;
    secondsFormat: TFormatSettings;
    dumpScheduleMode: Boolean;
    validateStrictMode: Boolean;
    convertSourceFileName: string;
    convertTargetFileName: string;
begin
    Result := 0;
    fileName := '';
    convertMode := False;
    serverMode := False;
    FoutputFileName := '';
    FrangeMode := False;
    dumpScheduleMode := False;
    validateStrictMode := False;
    FfallbackDurationSec := 0;
    // --range and --fallback-duration take seconds with a '.' decimal separator regardless of the
    // machine's locale.
    secondsFormat := DefaultFormatSettings;
    secondsFormat.DecimalSeparator := '.';
    convertSourceFileName := '';
    convertTargetFileName := '';

    // Parse arguments
    i := 1;
    while i <= ParamCount do
    begin
        arg := ParamStr(i);
        if (arg = '--help') or (arg = '-h') or (arg = '/?') then
        begin
            printUsage;
            Exit;
        end
        else if arg = '-o' then
        begin
            if i >= ParamCount then
            begin
                WriteLn(ErrOutput, 'ERROR: -o requires a filename');
                Result := 1;
                Exit;
            end;
            Inc(i);
            FoutputFileName := ParamStr(i);
        end
        else if arg = '--range' then
        begin
            if i + 2 > ParamCount then
            begin
                WriteLn(ErrOutput, 'ERROR: --range requires start and end times in seconds');
                Result := 1;
                Exit;
            end;
            Inc(i);
            if not TryStrToFloat(ParamStr(i), FrangeStartSec, secondsFormat) then
            begin
                WriteLn(ErrOutput, 'ERROR: --range start is not a number: ', ParamStr(i));
                Result := 1;
                Exit;
            end;
            Inc(i);
            if not TryStrToFloat(ParamStr(i), FrangeEndSec, secondsFormat) then
            begin
                WriteLn(ErrOutput, 'ERROR: --range end is not a number: ', ParamStr(i));
                Result := 1;
                Exit;
            end;
            if FrangeEndSec <= FrangeStartSec then
            begin
                WriteLn(ErrOutput, 'ERROR: --range end must be greater than start');
                Result := 1;
                Exit;
            end;
            FrangeMode := True;
        end
        else if arg = '--fallback-duration' then
        begin
            // NP-D20: длительность из Настроек «Новый проект» (NP-D16) для расписания без своего
            // конца. Разбор — по образцу --range: те же настройки числа, та же форма ошибок.
            if i >= ParamCount then
            begin
                WriteLn(ErrOutput, 'ERROR: --fallback-duration requires a duration in seconds');
                Result := 1;
                Exit;
            end;
            Inc(i);
            if not TryStrToFloat(ParamStr(i), FfallbackDurationSec, secondsFormat) then
            begin
                WriteLn(ErrOutput, 'ERROR: --fallback-duration is not a number: ', ParamStr(i));
                Result := 1;
                Exit;
            end;
            if FfallbackDurationSec <= 0 then
            begin
                WriteLn(ErrOutput, 'ERROR: --fallback-duration must be greater than zero');
                Result := 1;
                Exit;
            end;
        end
        else if arg = '--convert-audio' then
        begin
            if i + 2 > ParamCount then
            begin
                WriteLn(ErrOutput, 'ERROR: --convert-audio requires input and output filenames');
                Result := 1;
                Exit;
            end;
            convertMode := True;
            Inc(i);
            convertSourceFileName := ParamStr(i);
            Inc(i);
            convertTargetFileName := ParamStr(i);
        end
        else if arg = '--selftest-rand-jump' then
        begin
            Result := runRandJumpSelfTest;
            Exit;
        end
        else if arg = '--selftest-live-unmute' then
        begin
            if i + 2 > ParamCount then
            begin
                WriteLn(ErrOutput, 'ERROR: --selftest-live-unmute requires <file.gnaural> <voice>');
                Result := 1;
                Exit;
            end;
            try
                Result := runLiveUnmuteSelfTest(ParamStr(i + 1), StrToInt(ParamStr(i + 2)));
            except
                on E: Exception do
                begin
                    WriteLn(ErrOutput, 'ERROR: ', E.Message);
                    Result := 1;
                end;
            end;
            Exit;
        end
        else if arg = '--dump-schedule' then
            dumpScheduleMode := True
        else if arg = '--validate-strict' then
            validateStrictMode := True
        else if arg = '--server' then
            serverMode := True
        else if arg = '--log' then
        begin
            WriteLn(ErrOutput, 'ERROR: --log is no longer supported.');
            Result := 1;
            Exit;
        end
        else if arg = '--log-format' then
        begin
            WriteLn(ErrOutput, 'ERROR: --log-format is no longer supported.');
            Result := 1;
            Exit;
        end
        else if Pos('--log-format=', LowerCase(arg)) = 1 then
        begin
            WriteLn(ErrOutput, 'ERROR: --log-format is no longer supported.');
            Result := 1;
            Exit;
        end
        else if fileName = '' then
            fileName := arg
        else
        begin
            WriteLn(ErrOutput, 'ERROR: Unexpected argument: ', arg);
            Result := 1;
            Exit;
        end;
        Inc(i);
    end;

    { NP-D20 (new-project): --fallback-duration — это БЮДЖЕТ ОФЛАЙН-РЕНДЕРА, и больше ничей. У
      остальных режимов рендера нет вовсе (--validate-strict, --dump-schedule), либо источник у
      него свой (--convert-audio), либо расписание по условию играет до остановки (--server и
      живое воспроизведение без -o). Отказ формулируется как у соседних флагов — молча принять
      флаг, который ни на что не влияет, хуже, чем сказать об этом. }
    if FfallbackDurationSec > 0 then
    begin
        if serverMode then
        begin
            WriteLn(ErrOutput, 'ERROR: --fallback-duration is not supported with --server.');
            Result := 1;
            Exit;
        end;

        if dumpScheduleMode then
        begin
            WriteLn(ErrOutput, 'ERROR: --fallback-duration is not supported with --dump-schedule.');
            Result := 1;
            Exit;
        end;

        if validateStrictMode then
        begin
            WriteLn(ErrOutput, 'ERROR: --fallback-duration is not supported with --validate-strict.');
            Result := 1;
            Exit;
        end;

        if convertMode then
        begin
            WriteLn(ErrOutput, 'ERROR: --fallback-duration is not supported with --convert-audio.');
            Result := 1;
            Exit;
        end;

        if FoutputFileName = '' then
        begin
            WriteLn(ErrOutput, 'ERROR: --fallback-duration requires -o <file.wav|file.flac>');
            Result := 1;
            Exit;
        end;
    end;

    { track-editor TE5.5 (owner 2026-07-31): the strict pass. Reading stays lenient — this
      is opt-in, so the track editor can refuse hand-written XML that Gnaural would have
      swallowed (a stale <entrycount>, basefreq="abc", a negative duration). It loads no
      schedule and runs no generator: a DOM walk only, cheap enough to call while typing. }
    if validateStrictMode then
    begin
        if serverMode then
        begin
            WriteLn(ErrOutput, 'ERROR: --validate-strict is not supported with --server.');
            Result := 1;
            Exit;
        end;

        if dumpScheduleMode then
        begin
            WriteLn(ErrOutput, 'ERROR: --validate-strict is not supported with --dump-schedule.');
            Result := 1;
            Exit;
        end;

        if fileName = '' then
        begin
            WriteLn(ErrOutput, 'ERROR: --validate-strict requires a .gnaural file.');
            Result := 1;
            Exit;
        end;

        try
            if not FileExists(fileName) then
                raise Exception.CreateFmt('File not found: %s', [fileName]);
            WriteLn(validateGnauralFileToJson(fileName));
        except
            on E: Exception do
            begin
                { Malformed XML lands here with the reader's own line and position — the same
                  text --dump-schedule produces, so callers keep one way of reading it. }
                WriteLn(ErrOutput, 'ERROR: ', E.Message);
                Result := 1;
            end;
        end;
        Exit;
    end;

    if dumpScheduleMode then
    begin
        if serverMode then
        begin
            WriteLn(ErrOutput, 'ERROR: --dump-schedule is not supported with --server.');
            Result := 1;
            Exit;
        end;

        if FoutputFileName <> '' then
        begin
            WriteLn(ErrOutput, 'ERROR: --dump-schedule is not supported with -o.');
            Result := 1;
            Exit;
        end;

        if fileName = '' then
        begin
            WriteLn(ErrOutput, 'ERROR: --dump-schedule requires a .gnaural file.');
            Result := 1;
            Exit;
        end;

        try
            loadScheduleFile(fileName);
            dumpSchedule;
        except
            on E: Exception do
            begin
                WriteLn(ErrOutput, 'ERROR: ', E.Message);
                Result := 1;
            end;
        end;
        Exit;
    end;

    if convertMode then
    begin
        if serverMode then
        begin
            WriteLn(ErrOutput, 'ERROR: --convert-audio is not supported with --server.');
            Result := 1;
            Exit;
        end;

        if dumpScheduleMode then
        begin
            WriteLn(ErrOutput, 'ERROR: --convert-audio is not supported with --dump-schedule.');
            Result := 1;
            Exit;
        end;

        if FoutputFileName <> '' then
        begin
            WriteLn(ErrOutput, 'ERROR: --convert-audio is not supported with -o.');
            Result := 1;
            Exit;
        end;

        if fileName <> '' then
        begin
            WriteLn(ErrOutput, 'ERROR: Unexpected .gnaural file when using --convert-audio.');
            Result := 1;
            Exit;
        end;

        try
            WriteLn('Converting audio: ', convertSourceFileName);
            convertAudioFile(convertSourceFileName, convertTargetFileName);
            WriteLn('Done. ', convertTargetFileName);
        except
            on E: Exception do
            begin
                WriteLn(ErrOutput, 'ERROR: ', E.Message);
                Result := 1;
            end;
        end;
        Exit;
    end;

    if serverMode then
    begin
        if FoutputFileName <> '' then
        begin
            WriteLn(ErrOutput, 'ERROR: -o is not supported with --server.');
            Result := 1;
            Exit;
        end;

        if fileName <> '' then
            loadScheduleFile(fileName);

        Result := runServer;
        Exit;
    end;

    if fileName = '' then
    begin
        printUsage;
        Result := 1;
        Exit;
    end;

    { SLW-D7 (score-levels-wait, F-0144): a render to a file prints its pulse — from before the
      schedule is read to right before its final lines (see GnauralPulse). Every exit of the render
      stops it: the final lines of loadAndRender stop it themselves (with the closing stage=end
      line on success), and this finally catches the rest — an exception from the load included —
      before Gnaural.pas prints the error. Live playback (no -o) has no pulse. }
    if FoutputFileName <> '' then
        pulseStart('schedule ' + fileName);
    try
        Result := loadAndRender(fileName);
    finally
        pulseStop(False);
    end;
end;

{*******************************************************************************
* loadAndRender — the tail of run for a .gnaural file: a render to a file, or live playback.
* Under the pulse every stdout line goes through stdoutLine, and the pulse stops BEFORE any line
* that ends the render — the final lines on success (pulseStop(True)), the error on a failure.
*******************************************************************************}
function TGnauralApp.loadAndRender(const aFileName: string): Integer;
var
    rangeFirstFrame, rangeFrameCount: Int64;
begin
    Result := 0;
    stdoutLine('Loading: ' + aFileName);
    loadScheduleFile(aFileName);

    printInfo;

    { NP-D20 (new-project, владелец 2026-09-16, п.17: «играть до остановки, экспорт по Настройкам»).
      У расписания, где ни один голос не владеет временем (все голоса пустые, все одноточечные, или
      голосов нет вовсе), конца НЕТ — и у офлайн-рендера его тоже нет. Молча записать пустой файл
      (как было до NP1.5: 44 байта заголовка) или крутиться вечно одинаково недопустимо, поэтому
      длину приносит флаг, а без флага -o отказывает и говорит, какой именно флаг нужен.

      Расписание С длительностью флаг ИГНОРИРУЕТ с предупреждением, а не отвергает: серверу (NP2.5)
      тогда можно подставлять его во ВСЕ вызовы -o, не спрашивая заранее, кончается ли расписание.
      Отказ здесь означал бы, что вызывающая сторона обязана знать ответ до запуска движка — то
      самое знание, ради которого движок и запускают. }
    if (FoutputFileName <> '') and (not Fschedule.hasDuration) then
    begin
        if FfallbackDurationSec <= 0 then
        begin
            pulseStop(False);
            WriteLn(ErrOutput, 'ERROR: schedule has no duration; pass --fallback-duration <seconds> to render it');
            Result := 1;
            Exit;
        end;

        { --range существует, чтобы вклеить кусок в КЭШИРОВАННЫЙ полный рендер (IR2.1), а полного
          рендера у такого расписания нет — склеивать не во что. Отказ кодом 2 — ровно тот, по
          которому вызывающая сторона перезапускает движок без --range (см. ветку ниже). }
        if FrangeMode then
        begin
            pulseStop(False);
            WriteLn(ErrOutput, 'ERROR: --range is not supported for this schedule');
            Result := 2;
            Exit;
        end;

        Fsynth.setRenderLimitSeconds(FfallbackDurationSec);
    end
    else if FfallbackDurationSec > 0 then
        WriteLn(ErrOutput, 'WARNING: --fallback-duration ignored: this schedule has a duration');

    if FrangeMode and (FoutputFileName = '') then
    begin
        WriteLn(ErrOutput, 'ERROR: --range requires -o <file.wav>');
        Result := 1;
        Exit;
    end;

    if FrangeMode then
    begin
        stdoutLine('Rendering range to audio file: ' + FoutputFileName);
        try
            if not renderSynthToWavRange(Fsynth, FoutputFileName, FrangeStartSec, FrangeEndSec,
                rangeFirstFrame, rangeFrameCount) then
            begin
                // Not an error: the schedule does not qualify (multi-loop, or a voice whose state
                // cannot be seeded — see IR-D6). The caller re-runs without --range.
                pulseStop(False);
                WriteLn(ErrOutput, 'ERROR: --range is not supported for this schedule');
                Result := 2;
                Exit;
            end;
        except
            on E: Exception do
            begin
                pulseStop(False);
                WriteLn(ErrOutput, 'ERROR: ', E.Message);
                Result := 1;
                Exit;
            end;
        end;
        pulseStop(True);
        // The window is snapped to the update-tick grid and may be extended, so the caller must
        // splice by THESE numbers, not by what it asked for.
        stdoutLine('Range: firstFrame=' + IntToStr(rangeFirstFrame) +
            ' frameCount=' + IntToStr(rangeFrameCount));
        printRenderStats;
        stdoutLine('Done. ' + FoutputFileName);
    end
    else if FoutputFileName <> '' then
    begin
        stdoutLine('Rendering to audio file: ' + FoutputFileName);
        try
            renderSynthToAudioFile(Fsynth, FoutputFileName);
        except
            on E: Exception do
            begin
                pulseStop(False);
                WriteLn(ErrOutput, 'ERROR: ', E.Message);
                Result := 1;
                Exit;
            end;
        end;
        pulseStop(True);
        printRenderStats;
        stdoutLine('Done. ' + FoutputFileName);
    end
    else
    begin
        // Real-time playback via PortAudio
        startAudioOutput;

        stdoutLine('Output latency: ' + IntToStr(FaudioOutput.OutputLatencyMs) + ' ms');
        WriteLn('Playing... Press Ctrl+C to stop.');
        WriteLn;

        while not Fsynth.isCompleted do
            Sleep(50);

        FaudioOutput.stop;

        WriteLn;
        WriteLn('Done.');
    end;
end;

end.
