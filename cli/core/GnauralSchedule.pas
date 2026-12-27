unit GnauralSchedule;

{$mode objfpc}{$H+}

interface

uses
    SysUtils, Classes, DOM, XMLRead,
    GnauralNoiseVoice;

const
    GNAURAL_SAMPLE_RATE    = 44100.0;

    { point-time-bound PTB-D1 (F-0121, владелец 2026-11-22: «27 ч, как в движке»): движок считает
      время голоса в сэмплах типа Cardinal — absoluteStart/absoluteEnd ниже, FcurrentSampleCount,
      FloopEndFrame и csc в GnauralSynth. За High(Cardinal) сэмплов время МОЛЧА заворачивается
      (голос 97392 с кончался на 0,451 с), а ещё дальше Round в calibrateVoice падает EInvalidOp.
      Предел — не подобранное число, а ёмкость счётчика: High(Cardinal) / 44100 ≈ 97391,5486 с
      (27 ч 03 мин). Запас на Round не нужен и равен нулю: Round(x) <= High(Cardinal) при любом
      x < High(Cardinal) + 0,5, а ошибка (N / 44100) * 44100 в double — около 1 ulp (5e-7).
      Та же формула в TS: GnauralCore/ui/composables/voice-duration-limit.ts (замок согласия).

      Приведения к Double НЕ декоративные: нетипизированное выражение FPC считает в наименьшей
      точности, точно хранящей операнды, — 44100.0 влезает в Single, и без приведений предел
      выходил 97391,54688 (замер PTB1.1: файл на 97391,548 с отклонялся). }
    GNAURAL_MAX_VOICE_SAMPLES      = High(Cardinal);
    GNAURAL_MAX_VOICE_DURATION_SEC = Double(GNAURAL_MAX_VOICE_SAMPLES) / Double(GNAURAL_SAMPLE_RATE);

    { sam-voice SAM-D3, SAM-D6: глубина голоса SAM — наибольшая разность фаз между ушами, градусы.
      Атрибут точки mindwave_sam_depth: нет его или в нём не число — умолчание, за границами —
      граница. Те же три числа в TS: GnauralCore/ui/composables/sam-depth.ts (замок согласия,
      gnaural-sam-voice.test.ts читает их отсюда текстом). }
    SAM_DEPTH_MIN     = 0.0;
    SAM_DEPTH_MAX     = 180.0;
    SAM_DEPTH_DEFAULT = 90.0;

type
    TVoiceType = (
        vtBinaural    = 0,
        vtPinkNoise   = 1,
        vtPCM         = 2,
        vtIsoPulse    = 3,
        vtIsoPulseAlt = 4,
        vtWaterdrops  = 5,
        vtRain        = 6,
        { sam-voice SAM-D1 (владелец 2026-12-26: «да, составь план и леджер по SAM»): несущая в обоих
          ушах одна, а разность фаз между ушами качается с частотой биения. Наш тип — оригинальный
          Gnaural и прежние сборки его не знают и играют как бинауральный. }
        vtSam         = 7,
        { noise-voice NV-D1 (владелец 2026-12-27: «Один тип «Шум»»): белый, розовый или коричневый шум с
          движением и шириной — GnauralNoiseVoice.pas. Тоже наш тип; прежний шум — vtPinkNoise. }
        vtNoise       = 8
    );

    TScheduleEntry = record
        duration              : Double;
        absoluteStart         : Cardinal;
        absoluteEnd           : Cardinal;
        volLstart             : Double;
        volLend               : Double;
        volLspread            : Double;
        volRstart             : Double;
        volRend               : Double;
        volRspread            : Double;
        basefreqStart         : Double;
        basefreqEnd           : Double;
        basefreqSpread        : Double;
        beatfreqHalfStart     : Double;
        beatfreqHalfEnd       : Double;
        beatfreqHalfSpread    : Double;
        // sam-voice SAM-D2: глубина, градусы; заполняется только у голоса vtSam, у прочих ноль.
        samDepthStart         : Double;
        samDepthEnd           : Double;
        samDepthSpread        : Double;
        // noise-voice NV-D2: движение и ширина, проценты; скорость движения, волн в минуту. Только у vtNoise.
        noiseFlowStart        : Double;
        noiseFlowEnd          : Double;
        noiseFlowSpread       : Double;
        noiseFlowRateStart    : Double;
        noiseFlowRateEnd      : Double;
        noiseFlowRateSpread   : Double;
        noiseWidthStart       : Double;
        noiseWidthEnd         : Double;
        noiseWidthSpread      : Double;
    end;

    PScheduleEntry = ^TScheduleEntry;

    TStringArray = array of string;

    {***************************************************************************
     * TVoice
     ***************************************************************************}
    TVoice = class
private
    Fid                     : Integer;
    FvoiceType              : TVoiceType;
    Fhidden                 : Boolean;
    Fmute                   : Boolean;
    Fmono                   : Boolean;
    Fcolor                  : string;
    Fdescription            : string;
    FaudioFilePath          : string;
    FtotalDuration          : Double;
    FentryCount             : Integer;
    Fentries                : array of TScheduleEntry;
    FisExternalStdin        : Boolean;
    FextInitBase            : Double;
    FextInitBeat            : Double;
    FextInitVolL            : Double;
    FextInitVolR            : Double;
    FextInitSamDepth        : Double;
    FextInitNoiseFlow       : Double;
    FextInitNoiseFlowRate   : Double;
    FextInitNoiseWidth      : Double;
    FnoiseColor             : TNoiseColor;
    FnoiseFlowKind          : TNoiseFlowKind;
    FnoiseFlowEars          : TNoiseFlowEars;

public
    constructor Create;
    destructor  Destroy; override;

    procedure   addEntry(const aEntry: TScheduleEntry);
    function    getEntry(aIndex: Integer): TScheduleEntry;
    // The same entry in place, without copying its fields and without the range check: for the synthesis,
    // which walks the entries of a loaded schedule. Valid until the next addEntry.
    function    entryAt(aIndex: Integer): PScheduleEntry; inline;

    { NP-D19 / NP-D20 (new-project, владелец 2026-09-16: «Пустой голос не должен ронять движок»).
      Три состояния голоса — и синтез спрашивает ровно про них, каждое ОДНИМ предикатом, чтобы
      последовательный рендер, параллельный и посев состояния не разошлись: до NP1.5 все три места
      звали getEntry(0) вслепую и голос с нулём entries обрывал рендер всего файла.

        isSilent    — ни одного <entry>: синтезировать нечего, голос пропускается ЦЕЛИКОМ, как
                      замьюченный. Именно пропускается, а не глушится громкостью: pink noise берёт
                      из ОБЩЕГО генератора, и холостой draw сдвинул бы звук соседних голосов.
        isStatic    — entries есть, но ни у одного нет duration > 0 (одна точка): голос ДЕРЖИТ
                      значения своего первого entry всё расписание (factor = 0, ровный тон).
        hasDuration — обычный голос. ТОЛЬКО такие решают, когда расписание кончилось; если их нет
                      ни одного, расписание не кончается вовсе (NP-D20).

      External-stdin голос — ни один из трёх: entries у него нет по построению (значения приходят
      из stdin), но молчать он не должен, и конца расписания он тоже не определяет. У него своя
      ветка в fillBuffer, и все три предиката его сознательно не признают своим. }
    function    isSilent: Boolean;
    function    isStatic: Boolean;
    function    hasDuration: Boolean;

    property Id             : Integer   read Fid              write Fid;
    property VoiceType      : TVoiceType read FvoiceType      write FvoiceType;
    property Hidden         : Boolean   read Fhidden          write Fhidden;
    property Mute           : Boolean   read Fmute            write Fmute;
    property Mono           : Boolean   read Fmono            write Fmono;
    property Color          : string    read Fcolor           write Fcolor;
    property Description    : string    read Fdescription     write Fdescription;
    property AudioFilePath  : string    read FaudioFilePath   write FaudioFilePath;
    property TotalDuration  : Double    read FtotalDuration;
    property EntryCount     : Integer   read FentryCount;
    property IsExternalStdin: Boolean   read FisExternalStdin write FisExternalStdin;
    property ExtInitBase    : Double    read FextInitBase     write FextInitBase;
    property ExtInitBeat    : Double    read FextInitBeat     write FextInitBeat;
    property ExtInitVolL    : Double    read FextInitVolL     write FextInitVolL;
    property ExtInitVolR    : Double    read FextInitVolR     write FextInitVolR;
    { sam-voice SAM-D12: глубина голоса SAM из stdin — из его <entry>, и держится всё время: протокол
      stdin её не несёт. }
    property ExtInitSamDepth: Double    read FextInitSamDepth write FextInitSamDepth;
    { noise-voice NV-D21: то же у голоса «Шум». }
    property ExtInitNoiseFlow: Double   read FextInitNoiseFlow write FextInitNoiseFlow;
    property ExtInitNoiseFlowRate: Double read FextInitNoiseFlowRate write FextInitNoiseFlowRate;
    property ExtInitNoiseWidth: Double  read FextInitNoiseWidth write FextInitNoiseWidth;
    { noise-voice NV-D1, NV-D22, NV-D24: свойства голоса «Шум»; у прочих типов — умолчания, их не видно. }
    property NoiseColor     : TNoiseColor read FnoiseColor    write FnoiseColor;
    property NoiseFlowKind  : TNoiseFlowKind read FnoiseFlowKind write FnoiseFlowKind;
    property NoiseFlowEars  : TNoiseFlowEars read FnoiseFlowEars write FnoiseFlowEars;
    end;

    {***************************************************************************
     * TGnauralSchedule
     ***************************************************************************}
    TGnauralSchedule = class
private
    Ftitle                  : string;
    Fauthor                 : string;
    Fdescription            : string;
    FbaseDir                : string;
    FtotalTime              : Double;
    FloopCount              : Integer;
    FoverallVolLeft         : Double;
    FoverallVolRight        : Double;
    FstereoSwap             : Boolean;
    { journal-first JF-D16 (owner 2026-08-02, requirement 11): a schedule is CYCLIC by default —
      the last entry's end wraps to the first point, which is why the last point has no stored
      values at all and a fade at the end of a schedule is impossible. <mindwave_cyclic>0</...>
      turns the wrap off: the last entry is then a terminal zero-duration one, its start IS the
      last point's values, and the entry before it interpolates INTO them. Absent tag (every file
      written before this) or 1 = on = byte-for-byte the old behaviour. }
    Fcyclic                 : Boolean;
    FvoiceCount             : Integer;
    Fvoices                 : array of TVoice;

private
    function    getChildText(aParent: TDOMNode; const aName: string): string;
    function    parseFloat(const aStr: string): Double;
    function    parseEntryValue(aEntryNode: TDOMElement; const aAttr: string; aMin, aMax, aDefault: Double): Double;
    procedure   appendArgument(var aArguments: TStringArray; const aValue: string);
    procedure   parseAndAddEntryNode(aVoice: TVoice; aEntryNode: TDOMElement);
    function    resolvePreparseGeneratorPath(const aGeneratorPath: string): string;
    function    runExternalCommand(
                    const aExecutable: string;
                    const aArguments: TStringArray;
                    out aStdoutText: string;
                    out aStderrText: string): Integer;
    procedure   runPreparseEntryGenerator(
                    aVoice: TVoice;
                    aEntryNode: TDOMElement;
                    aLineNo: Integer;
                    const aSourceFilePath: string);
    procedure   calibrateVoice(aVoice: TVoice);
    procedure   parseVoiceNode(aVoiceNode: TDOMNode; const aSourceFilePath: string);

public
    constructor Create;
    destructor  Destroy; override;

    procedure   loadFromFile(const aFileName: string);
    function    getVoice(aIndex: Integer): TVoice;
    { NP-D20: есть ли у расписания конец. False — ни один голос не владеет временем (все пустые,
      все одноточечные, или голосов нет вовсе): живое воспроизведение идёт до остановки, а офлайн
      рендер без --fallback-duration отказывает. Считается ТЕМ ЖЕ поголосным предикатом, который
      смотрит синтез, — иначе «конец есть» у приложения и «конец есть» у fillBuffer разъедутся. }
    function    hasDuration: Boolean;
    function    scheduleToJson: string;

    property Title          : string  read Ftitle;
    property Author         : string  read Fauthor;
    property Description    : string  read Fdescription;
    property TotalTime      : Double  read FtotalTime;
    property LoopCount      : Integer read FloopCount;
    property OverallVolLeft : Double  read FoverallVolLeft;
    property OverallVolRight: Double  read FoverallVolRight;
    property StereoSwap     : Boolean read FstereoSwap;
    property Cyclic         : Boolean read Fcyclic;
    property VoiceCount     : Integer read FvoiceCount;
    property BaseDir        : string  read FbaseDir;
    end;

implementation

uses
    Windows,
    Math,
    JsonLogWriter,
    LogCore,
    PatientDeadline,
    GnauralPulse;

var
    gDotFmt: TFormatSettings;

{*******************************************************************************
* jsonBool
*******************************************************************************}
function jsonBool(aValue: Boolean): string;
begin
    if aValue then
        Result := 'true'
    else
        Result := 'false';
end;

{*******************************************************************************
* voiceTypeToJsonName
*******************************************************************************}
function voiceTypeToJsonName(aVoiceType: TVoiceType): string;
begin
    case aVoiceType of
        vtBinaural:
            Result := 'binaural';
        vtPinkNoise:
            Result := 'pink_noise';
        vtPCM:
            Result := 'pcm';
        vtIsoPulse:
            Result := 'iso_pulse';
        vtIsoPulseAlt:
            Result := 'iso_pulse_alt';
        vtWaterdrops:
            Result := 'waterdrops';
        vtRain:
            Result := 'rain';
        vtSam:
            Result := 'sam';
        vtNoise:
            Result := 'noise';
    else
        Result := 'unknown';
    end;
end;

{ TVoice }

constructor TVoice.Create;
begin
    inherited Create;
    Fid := 0;
    FvoiceType := vtBinaural;
    Fhidden := False;
    Fmute := False;
    Fmono := False;
    Fcolor := '';
    Fdescription := '';
    FaudioFilePath := '';
    FtotalDuration := 0;
    FentryCount := 0;
    SetLength(Fentries, 0);
    FisExternalStdin := False;
    FextInitBase := 0;
    FextInitBeat := 0;
    FextInitVolL := 0;
    FextInitVolR := 0;
    FextInitSamDepth := 0;
    FextInitNoiseFlow := 0;
    FextInitNoiseFlowRate := 0;
    FextInitNoiseWidth := 0;
    FnoiseColor := NOISE_COLOR_DEFAULT;
    FnoiseFlowKind := NOISE_FLOW_KIND_DEFAULT;
    FnoiseFlowEars := NOISE_FLOW_EARS_DEFAULT;
end;

destructor TVoice.Destroy;
begin
    SetLength(Fentries, 0);
    inherited Destroy;
end;

procedure TVoice.addEntry(const aEntry: TScheduleEntry);
begin
    SetLength(Fentries, FentryCount + 1);
    Fentries[FentryCount] := aEntry;
    Inc(FentryCount);
end;

{*******************************************************************************
* getEntry
*******************************************************************************}
function TVoice.getEntry(aIndex: Integer): TScheduleEntry;
begin
    if (aIndex < 0) or (aIndex >= FentryCount) then
        raise Exception.CreateFmt('Voice entry index out of range: %d', [aIndex]);

    Result := Fentries[aIndex];
end;

function TVoice.entryAt(aIndex: Integer): PScheduleEntry; inline;
begin
    Result := @Fentries[aIndex];
end;

{*******************************************************************************
* isSilent / isStatic / hasDuration (NP-D19, NP-D20) — см. объявление.
*
* Отрицательная сумма длительностей (ленивый читатель её пропускает, --validate-strict — нет)
* попадает в isStatic, а не в hasDuration: голос без положительной длительности не имеет права
* решать, когда кончилось расписание.
*******************************************************************************}
function TVoice.isSilent: Boolean;
begin
    Result := (not FisExternalStdin) and (FentryCount = 0);
end;

function TVoice.isStatic: Boolean;
begin
    Result := (not FisExternalStdin) and (FentryCount > 0) and (FtotalDuration <= 0);
end;

function TVoice.hasDuration: Boolean;
begin
    Result := (not FisExternalStdin) and (FentryCount > 0) and (FtotalDuration > 0);
end;

{ TGnauralSchedule }

constructor TGnauralSchedule.Create;
begin
    inherited Create;
    Ftitle := '';
    Fauthor := '';
    Fdescription := '';
    FtotalTime := 0;
    FloopCount := 1;
    FoverallVolLeft := 1.0;
    FoverallVolRight := 1.0;
    FstereoSwap := False;
    Fcyclic := True;
    FvoiceCount := 0;
    SetLength(Fvoices, 0);
end;

destructor TGnauralSchedule.Destroy;
var
    i: Integer;
begin
    for i := 0 to FvoiceCount - 1 do
        FreeAndNil(Fvoices[i]);
    SetLength(Fvoices, 0);
    inherited Destroy;
end;

function TGnauralSchedule.getChildText(aParent: TDOMNode; const aName: string): string;
var
    node: TDOMNode;
begin
    Result := '';
    node := aParent.FirstChild;
    while node <> nil do
    begin
        if (node.NodeType = ELEMENT_NODE) and (string(node.NodeName) = aName) then
        begin
            Result := UTF8Encode(node.TextContent);
            Exit;
        end;
        node := node.NextSibling;
    end;
end;

function TGnauralSchedule.parseFloat(const aStr: string): Double;
begin
    if not TryStrToFloat(Trim(aStr), Result, gDotFmt) then
        Result := 0.0;
end;

{*******************************************************************************
* parseEntryValue (sam-voice SAM-D3, SAM-D6; noise-voice NV-D8) — величина из атрибута точки, у которой
* есть границы и умолчание: глубина SAM, движение, скорость и ширина «Шума».
*
* Не через parseFloat: тот отвечает нулём и на «нет атрибута», и на «не число», а ноль здесь —
* законное значение (звук стоит в центре). NaN тоже «не число»: TryStrToFloat его принимает.
*******************************************************************************}
function TGnauralSchedule.parseEntryValue(aEntryNode: TDOMElement; const aAttr: string;
    aMin, aMax, aDefault: Double): Double;
begin
    if (not TryStrToFloat(Trim(string(aEntryNode.GetAttribute(DOMString(aAttr)))), Result, gDotFmt)) or
        IsNan(Result) then
        Exit(aDefault);
    if Result < aMin then
        Result := aMin
    else if Result > aMax then
        Result := aMax;
end;

{*******************************************************************************
* namedValue (noise-voice NV-D8) — номер значения с таким именем; незнакомое или пустое — умолчание.
*******************************************************************************}
function namedValue(const aText: string; const aNames: array of string; aDefault: Integer): Integer;
var
    i: Integer;
begin
    for i := 0 to High(aNames) do
        if aNames[i] = aText then
            Exit(i);
    Result := aDefault;
end;

{*******************************************************************************
* appendArgument
*******************************************************************************}
procedure TGnauralSchedule.appendArgument(var aArguments: TStringArray; const aValue: string);
var
    argCount: Integer;
begin
    argCount := Length(aArguments);
    SetLength(aArguments, argCount + 1);
    aArguments[argCount] := aValue;
end;

{*******************************************************************************
* parseAndAddEntryNode
*******************************************************************************}
procedure TGnauralSchedule.parseAndAddEntryNode(aVoice: TVoice; aEntryNode: TDOMElement);
var
    entry: TScheduleEntry;
begin
    FillChar(entry, SizeOf(entry), 0);
    entry.duration          := parseFloat(string(aEntryNode.GetAttribute('duration')));
    entry.volLstart         := parseFloat(string(aEntryNode.GetAttribute('volume_left')));
    entry.volRstart         := parseFloat(string(aEntryNode.GetAttribute('volume_right')));
    entry.beatfreqHalfStart := parseFloat(string(aEntryNode.GetAttribute('beatfreq'))) / 2;
    entry.basefreqStart     := parseFloat(string(aEntryNode.GetAttribute('basefreq')));
    if aVoice.VoiceType = vtSam then
        entry.samDepthStart := parseEntryValue(aEntryNode, 'mindwave_sam_depth',
            SAM_DEPTH_MIN, SAM_DEPTH_MAX, SAM_DEPTH_DEFAULT)
    else if aVoice.VoiceType = vtNoise then
    begin
        entry.noiseFlowStart := parseEntryValue(aEntryNode, 'mindwave_noise_flow',
            NOISE_FLOW_MIN, NOISE_FLOW_MAX, NOISE_FLOW_DEFAULT);
        entry.noiseFlowRateStart := parseEntryValue(aEntryNode, 'mindwave_noise_flow_rate',
            NOISE_FLOW_RATE_MIN, NOISE_FLOW_RATE_MAX, NOISE_FLOW_RATE_DEFAULT);
        entry.noiseWidthStart := parseEntryValue(aEntryNode, 'mindwave_noise_width',
            NOISE_WIDTH_MIN, NOISE_WIDTH_MAX, NOISE_WIDTH_DEFAULT);
    end;
    aVoice.addEntry(entry);
end;

{*******************************************************************************
* resolvePreparseGeneratorPath
*******************************************************************************}
function TGnauralSchedule.resolvePreparseGeneratorPath(const aGeneratorPath: string): string;
var
    normalizedPath: string;
begin
    normalizedPath := Trim(aGeneratorPath);
    if normalizedPath = '' then
        raise Exception.Create('Preparse entry requires a non-empty generator path.');

    if ExtractFileDrive(normalizedPath) <> '' then
    begin
        Result := ExpandFileName(normalizedPath);
        Exit;
    end;

    Result := ExpandFileName(FbaseDir + normalizedPath);
    if CompareText(Copy(Result, 1, Length(FbaseDir)), FbaseDir) <> 0 then
        raise Exception.CreateFmt('Preparse generator path is outside schedule directory: %s', [normalizedPath]);
end;

{*******************************************************************************
* generatorTimeoutMs
*   Срок генератора. GNAURAL_GENERATOR_TIMEOUT_MS — ручка замка (gnaural-generator-deadline.test.ts):
*   30 с в наборе не выждать. Негодное значение — умолчание, как у GNAURAL_START_CANCEL_GRACE_MS.
*******************************************************************************}
function generatorTimeoutMs: DWORD;
const
    GENERATOR_TIMEOUT_MS = 30000;
var
    value: Integer;
begin
    Result := GENERATOR_TIMEOUT_MS;
    if TryStrToInt(Trim(SysUtils.GetEnvironmentVariable('GNAURAL_GENERATOR_TIMEOUT_MS')), value) and
        (value > 0) then
        Result := DWORD(value);
end;

{*******************************************************************************
* runExternalCommand
*
* Граница с WinAPI здесь ОБЯЗАНА быть Unicode (F-0062, инвариант QA-I65).
*
* Весь движок работает в UTF-8 — это JF6.4, закреплённое в Gnaural.pas
* (SetMultiByteConversionCodePage + SetMultiByteRTLFileSystemCodePage). ANSI-вариант WinAPI читает
* переданные байты как кодовую страницу системы (GetACP, здесь 1251), поэтому CreateProcessA с
* PChar(commandLineText) получал UTF-8 и складывал из него другой путь: расписание в каталоге с
* кириллицей не запускало препарсер-генератор вовсе — «Failed to start preparse generator process:
* … (error code 2)», ERROR_FILE_NOT_FOUND. Кодовая страница тут не спасает даже когда буквы в ней
* представимы: ACP ≠ UTF-8 — уже расхождение.
*
* Поэтому команда собирается в UnicodeString и уходит в CreateProcessW. Приведение
* string -> UnicodeString конвертирует ПО МЕТКЕ строки (её собственной кодовой странице), а не по
* предположению вызывающего, — это честнее UTF8Decode: если байты вдруг придут не в UTF-8, метка
* всё равно опишет их правильно. Приведение записано ЯВНО: неявное даёт под -vwnhi warning
* «Implicit string type conversion from AnsiString to UnicodeString», а тут конверсия и есть
* предмет разговора — её место видно в коде. UniqueString нужен и здесь: CreateProcessW правит
* переданный буфер командной строки на месте, а строка после приведения может делить счётчик ссылок.
*
* CreateFileW для 'nul' — той же однородности ради: имя устройства чисто ASCII и ни в какой кодовой
* странице не портится, но в этой функции больше не остаётся ни одного ANSI-вызова, о котором
* пришлось бы отдельно помнить.
*
* СРОК ГЕНЕРАТОРА — НА УМНЫХ ЧАСАХ (load-aware-deadlines LAD2.3, F-0151). В 30 с идёт только время,
* когда генератору (или его потомку) было на чём работать: исправный генератор, стоящий в очереди к
* процессору, не гасится, а вставший гасится в прежний срок (PatientDeadline.pas).
*******************************************************************************}
function TGnauralSchedule.runExternalCommand(
    const aExecutable: string;
    const aArguments: TStringArray;
    out aStdoutText: string;
    out aStderrText: string): Integer;
var
    secAttrs: TSecurityAttributes;
    startupInfo: TStartupInfoW;
    processInfo: TProcessInformation;
    stdoutReadHandle: THandle;
    stdoutWriteHandle: THandle;
    stderrReadHandle: THandle;
    stderrWriteHandle: THandle;
    nullInputHandle: THandle;
    stdoutStream: TStringStream;
    stderrStream: TStringStream;
    commandLineText: string;
    commandLineWide: UnicodeString;
    commandWaitResult: DWORD;
    processExitCode: DWORD;
    deadline: TPatientDeadline;
    timeoutMs: DWORD;
    argIndex: Integer;
    bytesAvailable: DWORD;
    bytesRead: DWORD;
    readBuffer: array[0..4095] of AnsiChar;
    readSize: DWORD;

    function quoteWindowsArgument(const aValue: string): string;
    var
        i: Integer;
        slashCount: Integer;
        ch: Char;
    begin
        if (aValue = '') or (Pos(' ', aValue) > 0) or (Pos(#9, aValue) > 0) or (Pos('"', aValue) > 0) then
        begin
            Result := '"';
            slashCount := 0;
            for i := 1 to Length(aValue) do
            begin
                ch := aValue[i];
                if ch = '\' then
                begin
                    Inc(slashCount);
                    Continue;
                end;

                if ch = '"' then
                begin
                    Result := Result + StringOfChar('\', slashCount * 2 + 1) + '"';
                    slashCount := 0;
                    Continue;
                end;

                if slashCount > 0 then
                begin
                    Result := Result + StringOfChar('\', slashCount);
                    slashCount := 0;
                end;

                Result := Result + ch;
            end;

            if slashCount > 0 then
                Result := Result + StringOfChar('\', slashCount * 2);

            Result := Result + '"';
            Exit;
        end;

        Result := aValue;
    end;

    procedure drainPipe(aPipeHandle: THandle; var aTarget: TStringStream);
    begin
        while PeekNamedPipe(aPipeHandle, nil, 0, nil, @bytesAvailable, nil) and (bytesAvailable > 0) do
        begin
            if bytesAvailable > SizeOf(readBuffer) then
                readSize := SizeOf(readBuffer)
            else
                readSize := bytesAvailable;

            if not ReadFile(aPipeHandle, readBuffer[0], readSize, bytesRead, nil) then
                Break;
            if bytesRead = 0 then
                Break;

            aTarget.Write(readBuffer[0], bytesRead);
        end;
    end;
begin
    aStdoutText := '';
    aStderrText := '';

    stdoutReadHandle := 0;
    stdoutWriteHandle := 0;
    stderrReadHandle := 0;
    stderrWriteHandle := 0;
    nullInputHandle := INVALID_HANDLE_VALUE;
    stdoutStream := nil;
    stderrStream := nil;
    deadline := nil;
    FillChar(processInfo, SizeOf(processInfo), 0);

    FillChar(secAttrs, SizeOf(secAttrs), 0);
    secAttrs.nLength := SizeOf(secAttrs);
    secAttrs.bInheritHandle := True;

    try
        if not CreatePipe(stdoutReadHandle, stdoutWriteHandle, @secAttrs, 0) then
            raise Exception.Create('Failed to create stdout pipe for preparse generator.');

        if not SetHandleInformation(stdoutReadHandle, HANDLE_FLAG_INHERIT, 0) then
            raise Exception.Create('Failed to configure stdout pipe handle inheritance.');

        if not CreatePipe(stderrReadHandle, stderrWriteHandle, @secAttrs, 0) then
            raise Exception.Create('Failed to create stderr pipe for preparse generator.');

        if not SetHandleInformation(stderrReadHandle, HANDLE_FLAG_INHERIT, 0) then
            raise Exception.Create('Failed to configure stderr pipe handle inheritance.');

        nullInputHandle := CreateFileW('nul', GENERIC_READ,
            FILE_SHARE_READ or FILE_SHARE_WRITE, @secAttrs, OPEN_EXISTING, 0, 0);
        if nullInputHandle = INVALID_HANDLE_VALUE then
            raise Exception.Create('Failed to open NUL device for preparse generator stdin.');

        stdoutStream := TStringStream.Create('');
        stderrStream := TStringStream.Create('');
        commandLineText := quoteWindowsArgument(aExecutable);
        for argIndex := Low(aArguments) to High(aArguments) do
            commandLineText := commandLineText + ' ' + quoteWindowsArgument(aArguments[argIndex]);

        FillChar(startupInfo, SizeOf(startupInfo), 0);
        startupInfo.cb := SizeOf(startupInfo);
        startupInfo.dwFlags := STARTF_USESHOWWINDOW or STARTF_USESTDHANDLES;
        startupInfo.wShowWindow := SW_HIDE;
        startupInfo.hStdInput := nullInputHandle;
        startupInfo.hStdOutput := stdoutWriteHandle;
        startupInfo.hStdError := stderrWriteHandle;

        commandLineWide := UnicodeString(commandLineText);
        UniqueString(commandLineWide);
        if not CreateProcessW(
            nil,
            PWideChar(commandLineWide),
            nil,
            nil,
            True,
            CREATE_NO_WINDOW,
            nil,
            nil,
            startupInfo,
            processInfo
        ) then
            raise Exception.CreateFmt(
                'Failed to start preparse generator process: %s (error code %d)',
                [aExecutable, GetLastError]);

        CloseHandle(nullInputHandle);
        nullInputHandle := INVALID_HANDLE_VALUE;

        if stdoutWriteHandle <> 0 then
        begin
            CloseHandle(stdoutWriteHandle);
            stdoutWriteHandle := 0;
        end;
        if stderrWriteHandle <> 0 then
        begin
            CloseHandle(stderrWriteHandle);
            stderrWriteHandle := 0;
        end;

        timeoutMs := generatorTimeoutMs;
        deadline := TPatientDeadline.Create(timeoutMs, processInfo.dwProcessId);
        while True do
        begin
            drainPipe(stdoutReadHandle, stdoutStream);
            drainPipe(stderrReadHandle, stderrStream);

            commandWaitResult := WaitForSingleObject(processInfo.hProcess, 10);
            if commandWaitResult = WAIT_OBJECT_0 then
                Break;
            if commandWaitResult = WAIT_FAILED then
                raise Exception.CreateFmt(
                    'WaitForSingleObject failed for preparse generator (error %d)',
                    [GetLastError]);
            if deadline.Expired then
            begin
                TerminateProcess(processInfo.hProcess, 1);
                raise Exception.CreateFmt(
                    'Preparse generator timed out after %d seconds: %s',
                    [timeoutMs div 1000, aExecutable]);
            end;
        end;

        drainPipe(stdoutReadHandle, stdoutStream);
        drainPipe(stderrReadHandle, stderrStream);

        processExitCode := DWORD(-1);
        if not GetExitCodeProcess(processInfo.hProcess, processExitCode) then
            raise Exception.Create('Failed to read preparse generator exit code.');

        aStdoutText := stdoutStream.DataString;
        aStderrText := stderrStream.DataString;
        Result := Integer(processExitCode);
    finally
        FreeAndNil(deadline);
        FreeAndNil(stdoutStream);
        FreeAndNil(stderrStream);
        if processInfo.hThread <> 0 then
            CloseHandle(processInfo.hThread);
        if processInfo.hProcess <> 0 then
            CloseHandle(processInfo.hProcess);
        if stdoutReadHandle <> 0 then
            CloseHandle(stdoutReadHandle);
        if stdoutWriteHandle <> 0 then
            CloseHandle(stdoutWriteHandle);
        if stderrReadHandle <> 0 then
            CloseHandle(stderrReadHandle);
        if stderrWriteHandle <> 0 then
            CloseHandle(stderrWriteHandle);
        if nullInputHandle <> INVALID_HANDLE_VALUE then
            CloseHandle(nullInputHandle);
    end;
end;

{*******************************************************************************
* runPreparseEntryGenerator
*******************************************************************************}
procedure TGnauralSchedule.runPreparseEntryGenerator(
    aVoice: TVoice;
    aEntryNode: TDOMElement;
    aLineNo: Integer;
    const aSourceFilePath: string);
var
    generatorPath: string;
    generatorArgs: TStringArray;
    attrIndex: Integer;
    attrNode: TDOMNode;
    attrName: string;
    attrValue: string;
    stdoutText: string;
    stderrText: string;
    exitCode: Integer;
    wrappedXml: string;
    generatedStream: TStringStream;
    generatedDoc: TXMLDocument;
    generatedNode: TDOMNode;
begin
    generatorPath := resolvePreparseGeneratorPath(string(aEntryNode.GetAttribute('generator')));
    if not FileExists(generatorPath) then
        raise Exception.CreateFmt('Preparse generator not found: %s', [generatorPath]);

    SetLength(generatorArgs, 0);
    appendArgument(generatorArgs, '--gnaural_file');
    appendArgument(generatorArgs, ExpandFileName(aSourceFilePath));
    appendArgument(generatorArgs, '--line_no');
    appendArgument(generatorArgs, IntToStr(aLineNo));

    for attrIndex := 0 to aEntryNode.Attributes.Length - 1 do
    begin
        attrNode := aEntryNode.Attributes.Item[attrIndex];
        if attrNode = nil then
            Continue;

        attrName := string(attrNode.NodeName);
        if (CompareText(attrName, 'type') = 0) or
            (CompareText(attrName, 'generator') = 0) then
            Continue;

        attrValue := string(attrNode.NodeValue);
        appendArgument(generatorArgs, '--' + attrName);
        appendArgument(generatorArgs, attrValue);
    end;

    // SLW-D7 (score-levels-wait): while the generator runs the pulse says so — the stage the server
    // does not judge (the generator has its own limit, generatorTimeoutMs); then back to the load.
    pulseStage(psGenerator, 'generator ' + generatorPath);
    try
        exitCode := runExternalCommand(generatorPath, generatorArgs, stdoutText, stderrText);
    finally
        pulseStage(psLoad, 'schedule ' + aSourceFilePath);
        pulseTick;
    end;
    if exitCode <> 0 then
    begin
        stderrText := Trim(stderrText);
        if stderrText = '' then
            stderrText := Trim(stdoutText);
        if stderrText = '' then
            stderrText := Format('Preparse generator failed with exit code %d', [exitCode]);

        raise Exception.CreateFmt('Preparse generator error (%s): %s', [generatorPath, stderrText]);
    end;

    stdoutText := Trim(stdoutText);
    if stdoutText = '' then
        Exit;

    wrappedXml := '<preparse_entries>' + stdoutText + '</preparse_entries>';
    generatedStream := TStringStream.Create(wrappedXml);
    generatedDoc := nil;
    try
        try
            ReadXMLFile(generatedDoc, generatedStream);
        except
            on E: Exception do
                raise Exception.Create('Preparse generator returned invalid XML: ' + E.Message);
        end;

        generatedNode := generatedDoc.DocumentElement.FirstChild;
        while generatedNode <> nil do
        begin
            if generatedNode.NodeType = ELEMENT_NODE then
            begin
                if string(generatedNode.NodeName) <> 'entry' then
                    raise Exception.CreateFmt(
                        'Preparse generator returned unsupported element <%s>',
                        [string(generatedNode.NodeName)]);

                parseAndAddEntryNode(aVoice, TDOMElement(generatedNode));
            end;

            generatedNode := generatedNode.NextSibling;
        end;
    finally
        FreeAndNil(generatedDoc);
        FreeAndNil(generatedStream);
    end;
end;

procedure TGnauralSchedule.calibrateVoice(aVoice: TVoice);
var
    e, j, n: Integer;
    totalDur: Double;
    dotFmt: TFormatSettings;
begin
    n := aVoice.EntryCount;
    if n = 0 then
        Exit;

    totalDur := 0;
    for j := 0 to n - 1 do
    begin
        totalDur := totalDur + aVoice.Fentries[j].duration;
        // PTB-D2: проверка ДО умножения — иначе сумма за пределом счётчика либо молча завернётся,
        // либо уронит Round с «Invalid floating point operation». `not (<=)` отказывает и на NaN.
        if not (totalDur <= GNAURAL_MAX_VOICE_DURATION_SEC) then
        begin
            dotFmt := DefaultFormatSettings;
            dotFmt.DecimalSeparator := '.';
            raise Exception.CreateFmt(
                'Voice %d is longer than the engine limit: %s s at entry %d, limit %s s ' +
                '(2^32-1 samples at 44100 Hz, about 27 h)',
                [aVoice.Id, FloatToStrF(totalDur, ffGeneral, 15, 0, dotFmt),
                 j, FloatToStrF(GNAURAL_MAX_VOICE_DURATION_SEC, ffFixed, 15, 3, dotFmt)]);
        end;
        aVoice.Fentries[j].absoluteEnd := Round(totalDur * GNAURAL_SAMPLE_RATE);
    end;
    aVoice.FtotalDuration := totalDur;

    for j := 0 to n - 1 do
    begin
        // Gnaural interpolates each entry toward the next one, wrapping the
        // last entry back to the first to keep the schedule cyclic.
        //
        // JF-D16: with <mindwave_cyclic>0</mindwave_cyclic> the last entry is TERMINAL instead —
        // its own end, so its (zero-duration) start values are where the entry before it
        // interpolates to. That is what makes a fade at the end of a schedule audible at all;
        // under the wrap the last point's values are not stored anywhere and are silently lost.
        if j + 1 >= n then
        begin
            if Fcyclic then
                e := 0
            else
                e := j;
        end
        else
            e := j + 1;

        aVoice.Fentries[j].beatfreqHalfEnd    := aVoice.Fentries[e].beatfreqHalfStart;
        aVoice.Fentries[j].beatfreqHalfSpread := aVoice.Fentries[j].beatfreqHalfEnd - aVoice.Fentries[j].beatfreqHalfStart;

        aVoice.Fentries[j].basefreqEnd        := aVoice.Fentries[e].basefreqStart;
        aVoice.Fentries[j].basefreqSpread     := aVoice.Fentries[j].basefreqEnd - aVoice.Fentries[j].basefreqStart;

        aVoice.Fentries[j].volLend            := aVoice.Fentries[e].volLstart;
        aVoice.Fentries[j].volLspread         := aVoice.Fentries[j].volLend - aVoice.Fentries[j].volLstart;

        aVoice.Fentries[j].volRend            := aVoice.Fentries[e].volRstart;
        aVoice.Fentries[j].volRspread         := aVoice.Fentries[j].volRend - aVoice.Fentries[j].volRstart;

        aVoice.Fentries[j].samDepthEnd        := aVoice.Fentries[e].samDepthStart;
        aVoice.Fentries[j].samDepthSpread     := aVoice.Fentries[j].samDepthEnd - aVoice.Fentries[j].samDepthStart;

        aVoice.Fentries[j].noiseFlowEnd       := aVoice.Fentries[e].noiseFlowStart;
        aVoice.Fentries[j].noiseFlowSpread    := aVoice.Fentries[j].noiseFlowEnd - aVoice.Fentries[j].noiseFlowStart;

        aVoice.Fentries[j].noiseFlowRateEnd   := aVoice.Fentries[e].noiseFlowRateStart;
        aVoice.Fentries[j].noiseFlowRateSpread := aVoice.Fentries[j].noiseFlowRateEnd - aVoice.Fentries[j].noiseFlowRateStart;

        aVoice.Fentries[j].noiseWidthEnd      := aVoice.Fentries[e].noiseWidthStart;
        aVoice.Fentries[j].noiseWidthSpread   := aVoice.Fentries[j].noiseWidthEnd - aVoice.Fentries[j].noiseWidthStart;

        if j = 0 then
            aVoice.Fentries[j].absoluteStart := 0
        else
            aVoice.Fentries[j].absoluteStart := aVoice.Fentries[j - 1].absoluteEnd;
    end;

    if FtotalTime < totalDur then
        FtotalTime := totalDur;
end;

procedure TGnauralSchedule.parseVoiceNode(aVoiceNode: TDOMNode; const aSourceFilePath: string);
var
    e, en: TDOMNode;
    voice: TVoice;
    typeInt: Integer;
    resolvedAudioPath: string;
    entryLineNo: Integer;
    entryType: string;
begin
    voice := TVoice.Create;
    voice.Description := getChildText(aVoiceNode, 'description');
    voice.Id := StrToIntDef(getChildText(aVoiceNode, 'id'), 0);

    typeInt := StrToIntDef(getChildText(aVoiceNode, 'type'), 0);
    if (typeInt >= Ord(vtBinaural)) and (typeInt <= Ord(vtNoise)) then
        voice.VoiceType := TVoiceType(typeInt)
    else
        voice.VoiceType := vtBinaural;

    voice.Hidden := getChildText(aVoiceNode, 'mindwave_hidden') = '1';
    voice.Mute := getChildText(aVoiceNode, 'voice_mute') = '1';
    voice.Mono := getChildText(aVoiceNode, 'voice_mono') = '1';
    voice.Color := getChildText(aVoiceNode, 'mindwave_color');
    if voice.VoiceType = vtNoise then
    begin
        voice.NoiseColor := TNoiseColor(namedValue(Trim(getChildText(aVoiceNode, 'mindwave_noise_color')),
            NOISE_COLOR_NAMES, Ord(NOISE_COLOR_DEFAULT)));
        voice.NoiseFlowKind := TNoiseFlowKind(namedValue(Trim(getChildText(aVoiceNode, 'mindwave_noise_flow_kind')),
            NOISE_FLOW_KIND_NAMES, Ord(NOISE_FLOW_KIND_DEFAULT)));
        voice.NoiseFlowEars := TNoiseFlowEars(namedValue(Trim(getChildText(aVoiceNode, 'mindwave_noise_flow_ears')),
            NOISE_FLOW_EARS_NAMES, Ord(NOISE_FLOW_EARS_DEFAULT)));
    end;

    e := aVoiceNode.FirstChild;
    while e <> nil do
    begin
        if (e.NodeType = ELEMENT_NODE) and (string(e.NodeName) = 'entries') then
        begin
            entryLineNo := 0;
            en := e.FirstChild;
            while en <> nil do
            begin
                if (en.NodeType = ELEMENT_NODE) and (string(en.NodeName) = 'entry') then
                begin
                    entryType := string(TDOMElement(en).GetAttribute('type'));
                    if CompareText(entryType, 'preparse') = 0 then
                        runPreparseEntryGenerator(voice, TDOMElement(en), entryLineNo, aSourceFilePath)
                    else if (CompareText(entryType, 'external') = 0) and
                        (CompareText(string(TDOMElement(en).GetAttribute('input')), 'stdin') = 0) then
                    begin
                        voice.IsExternalStdin := True;
                        voice.ExtInitBase := parseFloat(string(TDOMElement(en).GetAttribute('basefreq')));
                        voice.ExtInitBeat := parseFloat(string(TDOMElement(en).GetAttribute('beatfreq')));
                        voice.ExtInitVolL := parseFloat(string(TDOMElement(en).GetAttribute('volume_left')));
                        voice.ExtInitVolR := parseFloat(string(TDOMElement(en).GetAttribute('volume_right')));
                        if voice.VoiceType = vtSam then
                            voice.ExtInitSamDepth := parseEntryValue(TDOMElement(en), 'mindwave_sam_depth',
                                SAM_DEPTH_MIN, SAM_DEPTH_MAX, SAM_DEPTH_DEFAULT)
                        else if voice.VoiceType = vtNoise then
                        begin
                            voice.ExtInitNoiseFlow := parseEntryValue(TDOMElement(en), 'mindwave_noise_flow',
                                NOISE_FLOW_MIN, NOISE_FLOW_MAX, NOISE_FLOW_DEFAULT);
                            voice.ExtInitNoiseFlowRate := parseEntryValue(TDOMElement(en), 'mindwave_noise_flow_rate',
                                NOISE_FLOW_RATE_MIN, NOISE_FLOW_RATE_MAX, NOISE_FLOW_RATE_DEFAULT);
                            voice.ExtInitNoiseWidth := parseEntryValue(TDOMElement(en), 'mindwave_noise_width',
                                NOISE_WIDTH_MIN, NOISE_WIDTH_MAX, NOISE_WIDTH_DEFAULT);
                        end;
                    end
                    // Once a voice is marked external, subsequent normal entries are ignored
                    else if not voice.IsExternalStdin then
                        parseAndAddEntryNode(voice, TDOMElement(en));

                    Inc(entryLineNo);
                end;
                en := en.NextSibling;
            end;
        end;
        e := e.NextSibling;
    end;

    calibrateVoice(voice);

    // Resolve WAV file path for PCM voices from description field
    if (voice.VoiceType = vtPCM) and (voice.Description <> '') then
    begin
        if ExtractFileDrive(voice.Description) <> '' then
        begin
            // Absolute path (drive-rooted) — use directly without base dir validation
            if FileExists(voice.Description) then
                voice.AudioFilePath := voice.Description
            else
                voice.AudioFilePath := '';
        end
        else
        begin
            resolvedAudioPath := ExpandFileName(FbaseDir + voice.Description);
            voice.AudioFilePath := resolvedAudioPath;
            if (CompareText(Copy(resolvedAudioPath, 1, Length(FbaseDir)), FbaseDir) <> 0) or
                (not FileExists(resolvedAudioPath)) then
                voice.AudioFilePath := '';
        end;
    end;

    SetLength(Fvoices, FvoiceCount + 1);
    Fvoices[FvoiceCount] := voice;
    Inc(FvoiceCount);
    pulseTick;      // SLW-D7: a parsed voice is a unit of the load
end;

procedure TGnauralSchedule.loadFromFile(const aFileName: string);
var
    i: Integer;
    doc: TXMLDocument;
    root, node: TDOMNode;
    s: string;
    sourceFilePath: string;
begin
    for i := 0 to FvoiceCount - 1 do
        FreeAndNil(Fvoices[i]);
    SetLength(Fvoices, 0);
    FvoiceCount := 0;
    FtotalTime := 0;
    sourceFilePath := ExpandFileName(aFileName);
    FbaseDir := IncludeTrailingPathDelimiter(ExtractFilePath(sourceFilePath));

    doc := nil;
    ReadXMLFile(doc, sourceFilePath);
    try
        root := doc.DocumentElement;
        Ftitle := '';
        Fauthor := '';
        Fdescription := '';
        FloopCount := 1;
        FoverallVolLeft := 1.0;
        FoverallVolRight := 1.0;
        FstereoSwap := False;
        Fcyclic := True; // JF-D16: absent tag = the historical, cyclic behaviour

        node := root.FirstChild;
        while node <> nil do
        begin
            if node.NodeType = ELEMENT_NODE then
            begin
                s := string(node.NodeName);
                if s = 'title' then
                    Ftitle := UTF8Encode(node.TextContent)
                else if s = 'author' then
                    Fauthor := UTF8Encode(node.TextContent)
                else if s = 'schedule_description' then
                    Fdescription := UTF8Encode(node.TextContent)
                else if s = 'loops' then
                    FloopCount := StrToIntDef(UTF8Encode(node.TextContent), 1)
                else if s = 'overallvolume_left' then
                    FoverallVolLeft := parseFloat(UTF8Encode(node.TextContent))
                else if s = 'overallvolume_right' then
                    FoverallVolRight := parseFloat(UTF8Encode(node.TextContent))
                else if s = 'stereoswap' then
                    FstereoSwap := UTF8Encode(node.TextContent) <> '0'
                else if s = 'mindwave_cyclic' then
                    Fcyclic := Trim(UTF8Encode(node.TextContent)) <> '0'
                else if s = 'voice' then
                    parseVoiceNode(node, sourceFilePath);
            end;
            node := node.NextSibling;
        end;
    finally
        FreeAndNil(doc);
    end;
end;

{*******************************************************************************
* getVoice
*******************************************************************************}
function TGnauralSchedule.getVoice(aIndex: Integer): TVoice;
begin
    if (aIndex < 0) or (aIndex >= FvoiceCount) then
        raise Exception.CreateFmt('Voice index out of range: %d', [aIndex]);

    Result := Fvoices[aIndex];
end;

{*******************************************************************************
* hasDuration (NP-D20) — см. объявление.
*******************************************************************************}
function TGnauralSchedule.hasDuration: Boolean;
var
    v: Integer;
begin
    Result := False;
    for v := 0 to FvoiceCount - 1 do
        if Fvoices[v].hasDuration then
            Exit(True);
end;

{*******************************************************************************
* scheduleToJson
*******************************************************************************}
function TGnauralSchedule.scheduleToJson: string;
var
    i, j: Integer;
    entry: TScheduleEntry;
    voice: TVoice;
    jsonStream: TStringStream;
begin
    jsonStream := TStringStream.Create('');
    try
        jsonStream.WriteString('{');
        jsonStream.WriteString('"title":"' + jsonEscape(Ftitle) + '"');
        jsonStream.WriteString(',"author":"' + jsonEscape(FAuthor) + '"');
        jsonStream.WriteString(',"description":"' + jsonEscape(Fdescription) + '"');
        jsonStream.WriteString(',"totalTimeSec":' + jsonLogFloat3(FtotalTime));
        jsonStream.WriteString(',"loopCount":' + IntToStr(FloopCount));
        jsonStream.WriteString(',"overallVolL":' + jsonLogFloat3(FoverallVolLeft));
        jsonStream.WriteString(',"overallVolR":' + jsonLogFloat3(FoverallVolRight));
        jsonStream.WriteString(',"stereoSwap":' + jsonBool(FstereoSwap));
        // JF-D16 (signature compatibility): the field appears ONLY when the wrap is off. Every
        // schedule written before this flag existed is cyclic, so their dumps — and therefore
        // every signature computed from them, in files and in journals alike — stay byte-identical.
        if not Fcyclic then
            jsonStream.WriteString(',"cyclic":false');
        jsonStream.WriteString(',"voiceCount":' + IntToStr(FvoiceCount));
        jsonStream.WriteString(',"voices":[');

        for i := 0 to FvoiceCount - 1 do
        begin
            voice := Fvoices[i];
            if i > 0 then
                jsonStream.WriteString(',');

            jsonStream.WriteString('{');
            jsonStream.WriteString('"id":' + IntToStr(voice.Id));
            jsonStream.WriteString(',"type":"' + jsonEscape(voiceTypeToJsonName(voice.VoiceType)) + '"');
            jsonStream.WriteString(',"typeIndex":' + IntToStr(Ord(voice.VoiceType)));
            jsonStream.WriteString(',"description":"' + jsonEscape(voice.Description) + '"');
            jsonStream.WriteString(',"hidden":' + jsonBool(voice.Hidden));
            jsonStream.WriteString(',"muted":' + jsonBool(voice.Mute));
            jsonStream.WriteString(',"mono":' + jsonBool(voice.Mono));
            if voice.Color <> '' then
                jsonStream.WriteString(',"color":"' + jsonEscape(voice.Color) + '"')
            else
                jsonStream.WriteString(',"color":null');
            // noise-voice NV-D14: как и у полей точек ниже — только у «Шума», прочие дампы прежние.
            if voice.VoiceType = vtNoise then
            begin
                jsonStream.WriteString(',"noiseColor":"' + NOISE_COLOR_NAMES[voice.NoiseColor] + '"');
                jsonStream.WriteString(',"noiseFlowKind":"' + NOISE_FLOW_KIND_NAMES[voice.NoiseFlowKind] + '"');
                jsonStream.WriteString(',"noiseFlowEars":"' + NOISE_FLOW_EARS_NAMES[voice.NoiseFlowEars] + '"');
            end;
            jsonStream.WriteString(',"audioFilePath":"' + jsonEscape(voice.AudioFilePath) + '"');
            jsonStream.WriteString(',"totalDurationSec":' + jsonLogFloat3(voice.TotalDuration));
            jsonStream.WriteString(',"entryCount":' + IntToStr(voice.EntryCount));
            jsonStream.WriteString(',"isExternalStdin":' + jsonBool(voice.IsExternalStdin));
            if voice.IsExternalStdin then
            begin
                jsonStream.WriteString(',"extInitBase":' + jsonLogFloat3(voice.ExtInitBase));
                jsonStream.WriteString(',"extInitBeat":' + jsonLogFloat3(voice.ExtInitBeat));
                jsonStream.WriteString(',"extInitVolL":' + jsonLogFloat3(voice.ExtInitVolL));
                jsonStream.WriteString(',"extInitVolR":' + jsonLogFloat3(voice.ExtInitVolR));
                if voice.VoiceType = vtSam then
                    jsonStream.WriteString(',"extInitSamDepth":' + jsonLogFloat3(voice.ExtInitSamDepth));
            end;
            jsonStream.WriteString(',"entries":[');

            for j := 0 to voice.EntryCount - 1 do
            begin
                entry := voice.getEntry(j);
                if j > 0 then
                    jsonStream.WriteString(',');

                jsonStream.WriteString('{');
                // Double(...) НЕ декоративный (как у GNAURAL_MAX_VOICE_DURATION_SEC): без него деление идёт в Single,
                // и после часа время точки уезжает на 1-7 мс - журнал не узнаёт файл (F-0153, LFJ-D2).
                jsonStream.WriteString('"startSec":' + jsonLogFloat3(entry.absoluteStart / Double(GNAURAL_SAMPLE_RATE)));
                jsonStream.WriteString(',"endSec":' + jsonLogFloat3(entry.absoluteEnd / Double(GNAURAL_SAMPLE_RATE)));
                jsonStream.WriteString(',"durationSec":' + jsonLogFloat3(entry.duration));
                jsonStream.WriteString(',"baseFreqStart":' + jsonLogFloat3(entry.basefreqStart));
                jsonStream.WriteString(',"baseFreqEnd":' + jsonLogFloat3(entry.basefreqEnd));
                jsonStream.WriteString(',"beatFreqHalfStart":' + jsonLogFloat3(entry.beatfreqHalfStart));
                jsonStream.WriteString(',"beatFreqHalfEnd":' + jsonLogFloat3(entry.beatfreqHalfEnd));
                jsonStream.WriteString(',"volLStart":' + jsonLogFloat3(entry.volLstart));
                jsonStream.WriteString(',"volLEnd":' + jsonLogFloat3(entry.volLend));
                jsonStream.WriteString(',"volRStart":' + jsonLogFloat3(entry.volRstart));
                jsonStream.WriteString(',"volREnd":' + jsonLogFloat3(entry.volRend));
                // sam-voice SAM-D7: ключи есть ТОЛЬКО у голоса SAM — дампы прочих файлов, а с ними и
                // подписи в журналах, остаются прежними байт в байт.
                if voice.VoiceType = vtSam then
                begin
                    jsonStream.WriteString(',"samDepthStart":' + jsonLogFloat3(entry.samDepthStart));
                    jsonStream.WriteString(',"samDepthEnd":' + jsonLogFloat3(entry.samDepthEnd));
                end
                else if voice.VoiceType = vtNoise then
                begin
                    jsonStream.WriteString(',"noiseFlowStart":' + jsonLogFloat3(entry.noiseFlowStart));
                    jsonStream.WriteString(',"noiseFlowEnd":' + jsonLogFloat3(entry.noiseFlowEnd));
                    jsonStream.WriteString(',"noiseFlowRateStart":' + jsonLogFloat3(entry.noiseFlowRateStart));
                    jsonStream.WriteString(',"noiseFlowRateEnd":' + jsonLogFloat3(entry.noiseFlowRateEnd));
                    jsonStream.WriteString(',"noiseWidthStart":' + jsonLogFloat3(entry.noiseWidthStart));
                    jsonStream.WriteString(',"noiseWidthEnd":' + jsonLogFloat3(entry.noiseWidthEnd));
                end;
                jsonStream.WriteString('}');
            end;

            jsonStream.WriteString(']}');
        end;

        jsonStream.WriteString(']}');
        Result := jsonStream.DataString;
    finally
        FreeAndNil(jsonStream);
    end;
end;

initialization
    gDotFmt := DefaultFormatSettings;
    gDotFmt.DecimalSeparator := '.';
    gDotFmt.ThousandSeparator := ',';

end.
