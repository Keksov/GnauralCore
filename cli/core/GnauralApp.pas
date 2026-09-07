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

    procedure   clearLoadedSchedule;
    procedure   dumpSchedule;
    procedure   emitLoadedEvent;
    procedure   emitPlaybackProgressEvent(aPositionSec: Double; aLoop: Integer);
    procedure   emitPlaybackCompletedEvent;
    procedure   loadScheduleFile(const aFileName: string);
    procedure   printInfo;
    procedure   printUsage;
    procedure   rebuildSynth;
    procedure   runServer;
    // ESR1.1a: одна строка из очереди читателя stdin. True = движку велено завершиться (quit).
    function    execStdinLine(const aLine: string): Boolean;
    // IR9.1: --selftest-rand-jump — bbRandJump must equal stepping the generator.
    function    runRandJumpSelfTest: Integer;
    procedure   startAudioOutput;
    procedure   stopPlayback(aResetToStart: Boolean = False);

public
    constructor Create;
    destructor  Destroy; override;

    function    run: Integer;
    end;

implementation

uses
    Windows,
    // ESR-D6: только RTL. Classes даёт TThread, SyncObjs — TCriticalSection и TEvent; оба юнита уже
    // собираются в этом проекте (GnauralSynth.pas, TRenderWorker), новых зависимостей сборки нет.
    Classes,
    SyncObjs,
    LogCore,
    JsonLogWriter,
    GnauralVoiceSynth,
    GnauralControlProtocol;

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

{*******************************************************************************
* writeStdoutLine
*******************************************************************************}
procedure writeStdoutLine(const aLine: string);
begin
    WriteLn(aLine);
    Flush(Output);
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
* readStdinLine
*******************************************************************************}
function readStdinLine(out aLine: string): Boolean;
begin
    aLine := '';
    if EOF(Input) then
        Exit(False);

    ReadLn(Input, aLine);
    Result := True;
end;

{*******************************************************************************
* bufferedStdinHasWholeLine
*
* F-0038 / QA-I45: в текстовом буфере Input лежит ЦЕЛАЯ непрочитанная строка?
*
* ReadLn(Input, ...) читает не построчно, а блоками до TextRecBufSize (в FPC это 256 байт — около
* пяти управляющих команд), поэтому после одной прочитанной строки в буфере обычно остаются
* следующие. Для PeekNamedPipe их не существует: труба уже отдала эти байты. Отсюда и был дефект —
* пачка команд залипала до следующего байта в трубе (mute целой дорожки гасил не все голоса).
*
* Спрашивается именно про ПОЛНУЮ строку (ESD-D3): на оборванном хвосте ReadLn ушёл бы ждать
* продолжения и остановил бы обработку команд — новый дефект вместо старого. Оборванный хвост
* по-прежнему дожидается трубы, как и раньше.
*******************************************************************************}
function bufferedStdinHasWholeLine: Boolean;
var
    rec: ^TextRec;
    i: SizeInt;
begin
    rec := @TextRec(Input);
    if rec^.BufPtr = nil then
        Exit(False);
    for i := rec^.BufPos to rec^.BufEnd - 1 do
        if rec^.BufPtr^[i] = #10 then
            Exit(True);
    Result := False;
end;

{*******************************************************************************
* bufferedStdinCancellingCommand
*
* ESC2.1 / ESC-D1 (план engine-start-cancel, продолжение F-0042): лежит ли в УЖЕ ПРОЧИТАННОМ
* буфере stdin команда, отменяющая запуск? Возвращает её имя ('stop' / 'quit') или пустую строку.
*
* ЗАЧЕМ. Командный цикл однопоточный: пока startAudioOutput открывает поток PortAudio (измерено
* 135..190 мс), stdin не читается вовсе, и `stop`, посланный следом за `start`, ждёт своей
* очереди. Звук за это время успевает начаться и держится до закрытия устройства — измерено
* 208..222 мс. Открывать устройство, зная, что следующая же команда его закроет, незачем.
*
* ПОЧЕМУ ПО БУФЕРУ, А НЕ ПО ТРУБЕ (ESC-D1). Здесь видно ровно то, что ReadLn уже забрал у ОС: он
* читает блоками до TextRecBufSize (256 байт — около пяти команд), поэтому пачка
* `load`+`start`+`stop`, посланная вплотную, попадает в буфер ОДНИМ чтением. BufPos НЕ ДВИГАЕТСЯ:
* проверка ничего не потребляет и порядок исполнения команд не меняет (ESC-D5) — отменяется ровно
* одна, а сам `stop` исполняется своим чередом и отвечает как обычно. Команда, ещё лежащая в трубе
* ОС и не попавшая в буфер, честно считается «не пришла»: PeekNamedPipe тут не помощник — байты
* буфера трубе уже не принадлежат, а ждать её появления значило бы задержать сам запуск.
*
* Разбирается только ЦЕЛАЯ строка (до #10) и только настоящим парсером команд: оборванный хвост
* пропускается, а слово «stop» внутри, например, имени файла в `load` отменой не считается.
*******************************************************************************}
function bufferedStdinCancellingCommand: string;
var
    rec: ^TextRec;
    i: SizeInt;
    ch: Char;
    line: string;
    cmd: TGnauralCommand;
begin
    Result := '';
    rec := @TextRec(Input);
    if rec^.BufPtr = nil then
        Exit;

    line := '';
    for i := rec^.BufPos to rec^.BufEnd - 1 do
    begin
        ch := rec^.BufPtr^[i];
        if ch <> #10 then
        begin
            if ch <> #13 then
                line := line + ch;
            Continue;
        end;

        if parseGnauralCommand(line, cmd) then
        begin
            if cmd.CmdType = gctStop then
                Exit('stop');
            if cmd.CmdType = gctQuit then
                Exit('quit');
        end;
        line := '';
    end;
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
* tryReadStdinLineWithTimeout
*******************************************************************************}
function tryReadStdinLineWithTimeout(out aLine: string;
    aTimeoutMs: DWORD; out aReachedEof: Boolean): Boolean;
var
    ok: BOOL;
    waitRes: DWORD;
    bytesAvail: DWORD;
    stdinHandle: THandle;
begin
    Result := False;
    aLine := '';
    aReachedEof := False;

    // F-0038 (QA-I45): сначала — то, что уже прочитано в буфер, и только потом вопрос трубе.
    // Спрашивать про наличие данных надо там же, где их читаешь.
    if bufferedStdinHasWholeLine then
    begin
        Result := readStdinLine(aLine);
        aReachedEof := not Result;
        Exit;
    end;

    stdinHandle := GetStdHandle(STD_INPUT_HANDLE);

    if stdinHandle = INVALID_HANDLE_VALUE then
    begin
        aReachedEof := True;
        Exit;
    end;

    if GetFileType(stdinHandle) <> FILE_TYPE_PIPE then
    begin
        Result := readStdinLine(aLine);
        aReachedEof := not Result;
        Exit;
    end;

    waitRes := WaitForSingleObject(stdinHandle, aTimeoutMs);
    if waitRes = WAIT_TIMEOUT then
        Exit;

    if waitRes <> WAIT_OBJECT_0 then
    begin
        aReachedEof := True;
        Exit;
    end;

    bytesAvail := 0;
    ok := PeekNamedPipe(stdinHandle, nil, 0, nil, @bytesAvail, nil);
    if not ok then
    begin
        aReachedEof := GetLastError() = ERROR_BROKEN_PIPE;
        Exit;
    end;

    if bytesAvail = 0 then
    begin
        // Some PTY/pipe setups can report WAIT_OBJECT_0 with no readable bytes.
        // Sleep for the caller timeout to avoid a hot spin in server loops.
        if aTimeoutMs > 0 then
            Sleep(aTimeoutMs);
        Exit;
    end;

    Result := readStdinLine(aLine);
    aReachedEof := not Result;
end;

{*******************************************************************************
* ЧИТАТЕЛЬ STDIN (ESR1.1a; решения ESR-D1, ESR-D2 плана engine-stdin-reader)
*
* ЗАЧЕМ. До ESR1.1a командный цикл опрашивал трубу сам: WaitForSingleObject + PeekNamedPipe, а в
* ветке «труба готова, а байтов нет» — Sleep(100) (F-0047, замок QA-I49). Отсюда задержка ответа
* 0..100 мс на ЛЮБУЮ команду и — главное — полная слепота цикла на всё время открытия устройства
* (135..190 мс) и остановки (208..222 мс): команды, пришедшие в это окно, ждали. Здесь ввод делает
* отдельный поток блокирующим ReadLn, а главный цикл ждёт событие.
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
*     тогда, когда не удалась сама укладка маркера. Образец — TRenderWorker.Execute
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
*******************************************************************************}
type
    // Вид элемента очереди: строка ввода, конец ввода, авария читателя. Маркеры идут В ОЧЕРЕДИ, а
    // не отдельным флагом, чтобы порядок «сначала доставленные строки, потом конец» сохранялся сам
    // собой (QA-I45: доставленная команда обязана быть обработана).
    TStdinItemKind = (sikLine, sikEof, sikFatal);

    TStdinItem = record
        Kind : TStdinItemKind;
        Text : string;
    end;

    {***************************************************************************
     * TStdinQueue — сырые элементы ввода. Сам по себе не потокобезопасен: все обращения идут либо
     * под GstdinLock (укладка и обмен), либо из главного потока по списку, которым он в этот
     * момент владеет единолично (см. takeStdinBatch).
     ***************************************************************************}
    TStdinQueue = class
    private
        Fitems  : array of TStdinItem;
        Fcount  : Integer;
    public
        procedure   add(aKind: TStdinItemKind; const aText: string);
        procedure   clear;
        function    get(aIndex: Integer): TStdinItem;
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
    Inc(Fcount);
end;

{*******************************************************************************
* TStdinQueue.clear
*
* Массив намеренно НЕ сжимается — он переиспользуется каждым обменом; строки отпускаются явно,
* иначе одна длинная пачка держала бы свою память до конца процесса.
*******************************************************************************}
procedure TStdinQueue.clear;
var
    i: Integer;
begin
    for i := 0 to Fcount - 1 do
        Fitems[i].Text := '';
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
* takeStdinBatch — снимок очереди обменом списков.
*
* ESR-D2: под секцией не происходит ничего, кроме обмена двумя ссылками — ни разбора, ни вывода, ни
* Delete(0) по одному элементу. Список, отдаваемый читателю, ОЧИЩАЕТСЯ до входа в секцию: в этот
* момент им владеет только главный поток. Двойная буферизация двумя постоянными объектами — чтобы
* ни один из списков никогда не освобождался и не создавался заново (ESR-D1(а)).
*******************************************************************************}
procedure takeStdinBatch;
var
    swap: TStdinQueue;
begin
    GstdinBatch.clear;

    GstdinLock.Enter;
    try
        swap := GstdinBatch;
        GstdinBatch := GstdinQueue;
        GstdinQueue := swap;
    finally
        GstdinLock.Leave;
    end;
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
                // первого байта — и возвращает True на закрытой трубе. (Он же считает концом
                // ввода байт #26, пока CtrlZMarksEOF = true, — это остаётся как было; снимает флаг
                // ESR1.1c.)
                if EOF(Input) then
                begin
                    pushStdinItem(sikEof, '');
                    Break;
                end;

                ReadLn(Input, line);
                pushStdinItem(sikLine, line);
            end;
        except
            // ESR-D1(б): молча умереть читатель права не имеет.
            on E: Exception do
                pushStdinItem(sikFatal, E.ClassName + ': ' + E.Message);
        end;
    finally
        // Разбудить главный поток при ЛЮБОМ исходе — в том числе если не удалась сама укладка
        // маркера выше.
        GstdinEvent.SetEvent;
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

    // Событие с АВТОСБРОСОМ (как FwakeEvent у TRenderWorker). Ручной сброс потребовал бы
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

    Fsynth := TGnauralSynth.Create(Fschedule);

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
    if Fschedule.VoiceCount = 0 then
        raise Exception.Create('No voices found in schedule.');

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
    WriteLn('Usage: gnaural.exe <file.gnaural> [options]');
    WriteLn;
    WriteLn('  Plays a binaural beat composition from a .gnaural XML file.');
    WriteLn('  Requires portaudio.dll in the same directory unless using offline output.');
    WriteLn;
    WriteLn('Options:');
    WriteLn('  -o <file.wav|file.flac>  Render to WAV or FLAC (offline, no audio device needed)');
    WriteLn('  --range <startSec> <endSec>  With -o <file.wav>: render ONLY that time window,');
    WriteLn('                 byte-identical to the same slice of a full render (for splicing).');
    WriteLn('                 Prints the actual window: "Range: firstFrame=N frameCount=M".');
    WriteLn('                 Exit code 2 = this schedule does not support ranged rendering.');
    WriteLn('  --convert-audio <input> <output>  Convert a source audio file to WAV or FLAC');
    WriteLn('  --dump-schedule <file.gnaural>  Dump calibrated schedule JSON to stdout');
    WriteLn('  --validate-strict <file>        Strict check (entrycount, entry values); JSON to stdout');
    WriteLn('  --server       Start persistent Bun-controlled server mode');
    WriteLn;
    WriteLn('Examples:');
    WriteLn('  gnaural.exe alert.gnaural');
    WriteLn('  gnaural.exe alert.gnaural -o output.wav');
    WriteLn('  gnaural.exe alert.gnaural -o output.flac');
    WriteLn('  gnaural.exe --convert-audio voice.flac voice.wav');
    WriteLn('  gnaural.exe --dump-schedule alert.gnaural');
    WriteLn('  gnaural.exe --server');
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
begin
    typeNames[vtBinaural]    := 'Binaural';
    typeNames[vtPinkNoise]   := 'PinkNoise';
    typeNames[vtPCM]         := 'PCM';
    typeNames[vtIsoPulse]    := 'IsoPulse';
    typeNames[vtIsoPulseAlt] := 'IsoPulseAlt';
    typeNames[vtWaterdrops]  := 'Waterdrops';
    typeNames[vtRain]        := 'Rain';

    mins := Trunc(Fschedule.TotalTime) div 60;
    secs := Trunc(Fschedule.TotalTime) mod 60;

    WriteLn('Title:    ', Fschedule.Title);
    WriteLn('Author:   ', Fschedule.Author);
    WriteLn('Duration: ', mins, 'm ', secs, 's  (', Fschedule.LoopCount, ' loop(s))');
    WriteLn('Voices:   ', Fschedule.VoiceCount);

    for i := 0 to Fschedule.VoiceCount - 1 do
    begin
        voice := Fschedule.getVoice(i);
        Write('  [', i, '] ', typeNames[voice.VoiceType]);
        Write('  entries=', voice.EntryCount);
        if voice.Mute then Write('  MUTED');
        if voice.Mono then Write('  mono');
        if voice.Description <> '' then Write('  "', voice.Description, '"');
        WriteLn;
        if (voice.VoiceType = vtPCM) and (voice.AudioFilePath = '') then
            WriteLn(ErrOutput, '  WARNING: PCM voice has no audio file; will be silent');
    end;
    WriteLn;
end;

{*******************************************************************************
* startAudioOutput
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
* runServer
*******************************************************************************}
procedure TGnauralApp.runServer;
var
    i: Integer;
    item: TStdinItem;
    stopLoop: Boolean;
    waitMs: Cardinal;
    positionSec: Double;
begin
    // ESR-D1/ESR-D2: ввод отдан отдельному потоку. Читатель поднимается ДО server_ready — см.
    // startStdinReader.
    startStdinReader;

    writeStdoutLine('{"event":"server_ready"}');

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
        // TRenderWorker в GnauralSynth.pas).
        if FaudioOutput <> nil then
            waitMs := PROGRESS_TICK_MS
        else
            waitMs := High(Cardinal);

        GstdinEvent.WaitFor(waitMs);

        // ESR-D2: ОДИН проход по снимку — и обратно наверх, к проверке завершения и прогрессу.
        // Внутреннего «пока очередь не пуста» здесь нет намеренно: плотная пачка команд иначе
        // голодила бы playback_completed.
        takeStdinBatch;

        stopLoop := False;
        for i := 0 to GstdinBatch.Count - 1 do
        begin
            item := GstdinBatch.get(i);
            case item.Kind of
                sikLine:
                    stopLoop := execStdinLine(item.Text);

                sikEof:
                begin
                    // Как и до ESR1.1a: труба закрыта — гасим воспроизведение и выходим с кодом 0.
                    stopPlayback(False);
                    stopLoop := True;
                end;

                sikFatal:
                begin
                    // ESR-D5 в объёме ESR1.1a: нежурнальный stderr доходит до emitError сервера.
                    // Код выхода <> 0 и сторож за молча умершим читателем — ESR1.1c.
                    WriteLn(ErrOutput, 'fatal: ', item.Text);
                    Flush(ErrOutput);
                    stopPlayback(False);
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
    end;
end;

{*******************************************************************************
* execStdinLine — разобрать и исполнить ОДНУ строку из очереди читателя.
*
* Результат: True — движку велено завершиться (quit); до ESR1.1a на этом месте стоял Break из
* командного цикла.
*
* Разбор идёт здесь, а не в читателе: сырая строка превращается в TGnauralCommand ровно один раз,
* при вычерпывании (ESR-D2), и весь вывод остаётся в главном потоке (ESR-D1(в)). Тело перенесено из
* runServer без изменений — ESR1.1a меняет только СПОСОБ ДОСТАВКИ строк.
*******************************************************************************}
function TGnauralApp.execStdinLine(const aLine: string): Boolean;
var
    cmd: TGnauralCommand;
    line: string;
    cancelReason: string;
begin
    Result := False;

    line := Trim(aLine);
    if line = '' then
        Exit;

    if not parseGnauralCommand(line, cmd) or
        (cmd.CmdType = gctUnknown) then
    begin
        writeStdoutLine(makeGnauralAck('unknown', False,
            'Unknown or malformed command'));
        Exit;
    end;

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
                if Fschedule = nil then
                    raise Exception.Create('No schedule loaded.');
                if FaudioOutput <> nil then
                    raise Exception.Create('Already running.');

                // ESC2.1: отменяющая команда УЖЕ лежит в буфере — устройство не открываем
                // вовсе. Проверка стоит ПОСЛЕ охранников: «No schedule loaded» и «Already
                // running» — ответы на неверный вызов, и отмена их не подменяет.
                cancelReason := bufferedStdinCancellingCommand;
                if cancelReason <> '' then
                    emitStartCancelledEvent(cancelReason)
                else
                begin
                    if Fsynth = nil then
                        rebuildSynth;

                    Fsynth.resume;
                    FlastProgressPos := -1;
                    startAudioOutput;
                    emitCommandAck(gctStart, True);
                end;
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
    stepped, jumped: LongInt;
    n: QWord;
begin
    Result := 0;
    for c := 0 to High(cases) do
    begin
        n := cases[c];
        bbSeedRand(3677, 127);
        for i := 1 to n do
            bbRand;
        stepped := bbRand;

        bbSeedRand(3677, 127);
        bbRandJump(n);
        jumped := bbRand;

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

function TGnauralApp.run: Integer;
var
    i: Integer;
    arg: string;
    fileName: string;
    convertMode: Boolean;
    serverMode: Boolean;
    rangeFormat: TFormatSettings;
    dumpScheduleMode: Boolean;
    validateStrictMode: Boolean;
    rangeFirstFrame, rangeFrameCount: Int64;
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
    // --range takes seconds with a '.' decimal separator regardless of the machine's locale.
    rangeFormat := DefaultFormatSettings;
    rangeFormat.DecimalSeparator := '.';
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
            if not TryStrToFloat(ParamStr(i), FrangeStartSec, rangeFormat) then
            begin
                WriteLn(ErrOutput, 'ERROR: --range start is not a number: ', ParamStr(i));
                Result := 1;
                Exit;
            end;
            Inc(i);
            if not TryStrToFloat(ParamStr(i), FrangeEndSec, rangeFormat) then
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

        runServer;
        Exit;
    end;

    if fileName = '' then
    begin
        printUsage;
        Result := 1;
        Exit;
    end;

    WriteLn('Loading: ', fileName);
    loadScheduleFile(fileName);

    printInfo;

    if FrangeMode and (FoutputFileName = '') then
    begin
        WriteLn(ErrOutput, 'ERROR: --range requires -o <file.wav>');
        Result := 1;
        Exit;
    end;

    if FrangeMode then
    begin
        WriteLn('Rendering range to audio file: ', FoutputFileName);
        try
            if not renderSynthToWavRange(Fsynth, FoutputFileName, FrangeStartSec, FrangeEndSec,
                rangeFirstFrame, rangeFrameCount) then
            begin
                // Not an error: the schedule does not qualify (multi-loop, or a voice whose state
                // cannot be seeded — see IR-D6). The caller re-runs without --range.
                WriteLn(ErrOutput, 'ERROR: --range is not supported for this schedule');
                Result := 2;
                Exit;
            end;
        except
            on E: Exception do
            begin
                WriteLn(ErrOutput, 'ERROR: ', E.Message);
                Result := 1;
                Exit;
            end;
        end;
        // The window is snapped to the update-tick grid and may be extended, so the caller must
        // splice by THESE numbers, not by what it asked for.
        WriteLn('Range: firstFrame=', rangeFirstFrame, ' frameCount=', rangeFrameCount);
        WriteLn('Done. ', FoutputFileName);
    end
    else if FoutputFileName <> '' then
    begin
        WriteLn('Rendering to audio file: ', FoutputFileName);
        try
            renderSynthToAudioFile(Fsynth, FoutputFileName);
        except
            on E: Exception do
            begin
                WriteLn(ErrOutput, 'ERROR: ', E.Message);
                Result := 1;
                Exit;
            end;
        end;
        WriteLn('Done. ', FoutputFileName);
    end
    else
    begin
        // Real-time playback via PortAudio
        startAudioOutput;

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
