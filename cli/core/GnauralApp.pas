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
    // ESR1.1b: один элемент вычерпанного пакета stdin — по ИНДЕКСУ в нём (индекс нужен
    // заглядыванию вперёд, ESR-D3: смотреть можно только на команды ПОСЛЕ текущей).
    // True = движку велено завершиться (quit).
    function    execStdinCommand(aIndex: Integer): Boolean;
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
    // ESR-D6: только RTL. Юнита Windows здесь больше нет: он держался на одной функции —
    // tryReadStdinLineWithTimeout (GetStdHandle, GetFileType, WaitForSingleObject, PeekNamedPipe,
    // Sleep), которую ESR1.1b удалил вместе со всем старым путём ввода. Sleep, оставшийся в
    // НЕсерверном run, объявлен в SysUtils (rtl/objpas/sysutils/osutilsh.inc), а CP_UTF8 и
    // SetTextCodePage — в System (rtl/inc/systemh.inc).
    // Classes даёт TThread, SyncObjs — TCriticalSection и TEvent; оба юнита уже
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
                // ту же ширину из сна опроса на 100 мс, то есть была случайной по фазе. Явная
                // пауза сверх окна — ESR1.2, умолчание 0.
                //
                // Цена, записанная в риски: не-отменяющая команда (seek, mute_voice, set_volume),
                // пришедшая в окно, ждёт его конца — до +190 мс к своей задержке.
                cancelReason := stdinCancellingCommandAfter(aIndex);
                if cancelReason = '' then
                begin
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
