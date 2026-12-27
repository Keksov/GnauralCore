unit GnauralNoiseVoice;

{*******************************************************************************
* noise-voice — голос «Шум» (тип 8): белый, розовый или коричневый шум с движением и шириной.
*
* Два независимых потока шума, A и B, раскладываются по ушам шириной; движение убавляет громкость,
* яркость (то, что выше NOISE_SPLIT_HZ) или то и другое. Формулу одобрил владелец по записям NV1.1.
*
* Всё, что звучит, — функция id голоса, номера отсчёта и положения волны (NV-D10): общего генератора
* (bbRand) голос не касается, поэтому прежний шум рядом с ним звучит как без него. Меняешь формулу —
* подними noise:N в VOICE_FORMULAS (GnauralCore/server/gnaural-audible-scope.ts, NV-D20): версии
* движка ключ кэша не знает, и без этого сервер отдаст прежний звук за новый.
*******************************************************************************}

{$mode objfpc}{$H+}
{ Перемножение в генераторе идёт по модулю 2^64 — переполнение здесь не ошибка. }
{$Q-}{$R-}

interface

type
    TNoiseColor     = (ncWhite, ncPink, ncBrown);
    TNoiseFlowKind  = (nfLoudness, nfBrightness, nfBoth);
    TNoiseFlowEars  = (neCommon, neSeparate);

const
    { NV-D8: имена значений — те, что стоят в файле и в дампе. Те же имена, границы и умолчания в TS:
      GnauralCore/ui/composables/noise-voice.ts и voice-point-params.ts; согласие держит
      gnaural-noise-voice.test.ts, он читает их отсюда текстом. }
    NOISE_COLOR_NAMES       : array[TNoiseColor] of string    = ('white', 'pink', 'brown');
    NOISE_FLOW_KIND_NAMES   : array[TNoiseFlowKind] of string = ('loudness', 'brightness', 'both');
    NOISE_FLOW_EARS_NAMES   : array[TNoiseFlowEars] of string = ('common', 'separate');

    NOISE_COLOR_DEFAULT     = ncPink;
    NOISE_FLOW_KIND_DEFAULT = nfBoth;
    NOISE_FLOW_EARS_DEFAULT = neCommon;

    { Движение и ширина — проценты, скорость движения — волны в минуту (NV-D23). }
    NOISE_FLOW_MIN          = 0.0;
    NOISE_FLOW_MAX          = 100.0;
    NOISE_FLOW_DEFAULT      = 0.0;
    NOISE_FLOW_RATE_MIN     = 1.0;
    NOISE_FLOW_RATE_MAX     = 30.0;
    NOISE_FLOW_RATE_DEFAULT = 7.5;
    NOISE_WIDTH_MIN         = 0.0;
    NOISE_WIDTH_MAX         = 100.0;
    NOISE_WIDTH_DEFAULT     = 100.0;

type
    { Память одного потока шума: полюса фильтра цвета (коричневому хватает первого) и низ для яркости. }
    TNoiseFilter = record
        b0, b1, b2, b3, b4, b5, b6 : Double;
        low                 : Double;
    end;

    TNoiseVoice = record
        Fcolor              : TNoiseColor;
        Fkind               : TNoiseFlowKind;
        Fears               : TNoiseFlowEars;
        FkeyA, FkeyB        : QWord;        // шум
        FkeyWaveL, FkeyWaveR: QWord;        // волна движения; при общей волне равны
        FfilterA, FfilterB  : TNoiseFilter;
        { NV-D11: номер отсчёта голоса. Растёт с каждым сыгранным отсчётом, через границу петли и
          перемотку, — узор не повторяется и щелчка на них нет. }
        Fframe              : Int64;
        { NV-D25: положение волны, целое; единица — 2^-NOISE_WAVE_BITS половины волны. }
        Fwave               : Int64;
        // Значения на текущие 16 отсчётов:
        FmixA, FmixB        : Double;       // ширина: L = A*FmixA + B*FmixB, R = A*FmixA - B*FmixB
        FgainL, FgainR      : Double;       // уровень цвета и движение громкости
        FhighL, FhighR      : Double;       // движение яркости: множитель того, что выше NOISE_SPLIT_HZ
    end;

procedure noiseVoiceInit(out aVoice: TNoiseVoice; aVoiceId: LongInt; aColor: TNoiseColor;
    aKind: TNoiseFlowKind; aEars: TNoiseFlowEars);

{ Значения точки в этот момент — раз в 16 отсчётов, до синтеза; затем волна идёт дальше (NV-D25). }
procedure noiseVoiceControl(var aVoice: TNoiseVoice; aFlow, aRate, aWidth: Double);

{ Волна проходит 16 отсчётов на скорости aRate — то же, что делает noiseVoiceControl, без остального. }
procedure noiseVoiceAdvance(var aVoice: TNoiseVoice; aRate: Double);

{ Рендер с середины: шум встаёт на отсчёт aFrame. Волну к нему подводит noiseVoiceAdvance. }
procedure noiseVoiceSeek(var aVoice: TNoiseVoice; aFrame: Int64);

{ Один отсчёт обоих ушей, в единицах 16-битного отсчёта при громкости 1. }
procedure noiseVoiceSample(var aVoice: TNoiseVoice; out aSampleL, aSampleR: Double);

implementation

const
    NOISE_SAMPLE_RATE       = 44100;
    NOISE_UPDATE_PERIOD     = 16;           // BB_UPDATE_PERIOD синтезатора

    { NV-D12: на каждом отсчёте, кратном NOISE_GRID_FRAMES, память фильтров строится заново по
      NOISE_WARMUP_FRAMES предыдущим числам потока. Так она зависит только от номера отсчёта, и рендер с
      середины не должен помнить всё, что было до него. Прогрев в 18 раз длиннее памяти самого медленного
      полюса (розовый, 0.99886): остаток меньше 1e-4 единицы 16-битного отсчёта. }
    NOISE_GRID_FRAMES       = 65536;
    NOISE_WARMUP_FRAMES     = 16384;

    { NV-D5: сколько движение 100 % убавляет в самой глубокой точке волны, дБ. }
    NOISE_FLOW_LOUDNESS_DB  = 6;
    NOISE_FLOW_BRIGHTNESS_DB = 12;
    NOISE_SPLIT_HZ          = 1000;
    NOISE_BROWN_HZ          = 20;           // ниже этого среза спад коричневого останавливается

    { NV-D7: средний уровень цвета при громкости 1, дБ от полной шкалы. Разница между цветами
      выравнивает их громкость на слух (BS.1770), а -16 у коричневого оставляет место его пикам. }
    NOISE_LEVEL_DB          : array[TNoiseColor] of Double = (-25.9, -22.4, -16.0);

    { NV-D27: своя волна правого уха идёт на четверть волны позже левой. Узлы обеих волн чередуются в одном
      ритме, и без сдвига уши поднимались бы и спадали почти вместе (сходство 0,78; со сдвигом — 0,02). }
    NOISE_EAR_SHIFT         = 0.5;          // в половинах волны

    NOISE_WAVE_BITS         = 40;
    NOISE_WAVE_UNIT         = Int64(1) shl NOISE_WAVE_BITS;

    GOLDEN                  = QWord($9E3779B97F4A7C15);

var
    gLevel                  : array[TNoiseColor] of Double; // во сколько раз умножить выход фильтра
    gSplitFactor            : Double;       // шаг однополюсного фильтра NOISE_SPLIT_HZ
    gBrownPole              : Double;

{ SplitMix64: номер, умноженный на GOLDEN, перемешивается в равномерное 64-битное число. }
function noiseMix(aValue: QWord): QWord; inline;
begin
    aValue := (aValue xor (aValue shr 30)) * QWord($BF58476D1CE4E5B9);
    aValue := (aValue xor (aValue shr 27)) * QWord($94D049BB133111EB);
    Result := aValue xor (aValue shr 31);
end;

{ Число потока aKey под номером aIndex, равномерно от -1 до 1. Номер бывает и отрицательным: прогрев
  перед нулевым отсчётом берёт числа до начала записи. }
function noiseRandom(aKey: QWord; aIndex: Int64): Double; inline;
const
    SCALE: Double = 1.0 / 9223372036854775808.0;
begin
    Result := Int64(noiseMix(aKey + QWord(aIndex) * GOLDEN)) * SCALE;
end;

function noiseColorStep(aColor: TNoiseColor; var aFilter: TNoiseFilter; aWhite: Double): Double; inline;
begin
    case aColor of
        ncPink:     // фильтр Келлета: спад 3 дБ на октаву
        begin
            aFilter.b0 := 0.99886 * aFilter.b0 + aWhite * 0.0555179;
            aFilter.b1 := 0.99332 * aFilter.b1 + aWhite * 0.0750759;
            aFilter.b2 := 0.969 * aFilter.b2 + aWhite * 0.153852;
            aFilter.b3 := 0.8665 * aFilter.b3 + aWhite * 0.3104856;
            aFilter.b4 := 0.55 * aFilter.b4 + aWhite * 0.5329522;
            aFilter.b5 := -0.7616 * aFilter.b5 - aWhite * 0.016898;
            Result := aFilter.b0 + aFilter.b1 + aFilter.b2 + aFilter.b3 + aFilter.b4 + aFilter.b5 +
                aFilter.b6 + aWhite * 0.5362;
            aFilter.b6 := aWhite * 0.115926;
        end;
        ncBrown:
        begin
            aFilter.b0 := gBrownPole * aFilter.b0 + aWhite;
            Result := aFilter.b0;
        end;
    else
        Result := aWhite;
    end;
end;

procedure noiseVoiceStep(var aVoice: TNoiseVoice; out aA, aB: Double); inline;
begin
    aA := noiseColorStep(aVoice.Fcolor, aVoice.FfilterA, noiseRandom(aVoice.FkeyA, aVoice.Fframe));
    aB := noiseColorStep(aVoice.Fcolor, aVoice.FfilterB, noiseRandom(aVoice.FkeyB, aVoice.Fframe));
    aVoice.FfilterA.low := aVoice.FfilterA.low + gSplitFactor * (aA - aVoice.FfilterA.low);
    aVoice.FfilterB.low := aVoice.FfilterB.low + gSplitFactor * (aB - aVoice.FfilterB.low);
    Inc(aVoice.Fframe);
end;

{ Память фильтров, какой она должна быть перед отсчётом Fframe. }
procedure noiseVoiceWarmUp(var aVoice: TNoiseVoice);
var
    i: Integer;
    a, b: Double;
begin
    FillChar(aVoice.FfilterA, SizeOf(TNoiseFilter), 0);
    FillChar(aVoice.FfilterB, SizeOf(TNoiseFilter), 0);
    Dec(aVoice.Fframe, NOISE_WARMUP_FRAMES);
    for i := 1 to NOISE_WARMUP_FRAMES do
        noiseVoiceStep(aVoice, a, b);
end;

{ Движение в положении aPosition (в половинах волны): 0 — ничего не убавлено, 1 — убавлено всё. Узлы
  чередуются — подъём, спад; место узла и его глубина случайны, между узлами переход плавный. }
function noiseWave(aKey: QWord; aPosition: Double): Double;

    function knotAt(aKnot: Int64): Double;
    begin
        Result := aKnot + 0.25 * noiseRandom(aKey, aKnot * 2);
    end;

    function knotValue(aKnot: Int64): Double;
    begin
        Result := 0.175 * (1 + noiseRandom(aKey, aKnot * 2 + 1));
        if Odd(aKnot) then
            Result := Result + 0.65;
    end;

var
    knot: Int64;
    from, t: Double;
begin
    knot := Trunc(aPosition);
    // Узел сдвинут не дальше четверти, поэтому отрезок — этот или соседний.
    if aPosition < knotAt(knot) then
        Dec(knot)
    else if aPosition >= knotAt(knot + 1) then
        Inc(knot);
    from := knotAt(knot);
    t := (aPosition - from) / (knotAt(knot + 1) - from);
    from := knotValue(knot);
    Result := from + (knotValue(knot + 1) - from) * t * t * (3 - 2 * t);
end;

procedure noiseVoiceInit(out aVoice: TNoiseVoice; aVoiceId: LongInt; aColor: TNoiseColor;
    aKind: TNoiseFlowKind; aEars: TNoiseFlowEars);

    function streamKey(aStream: Integer): QWord;
    begin
        Result := noiseMix(noiseMix(QWord(Int64(aVoiceId)) + GOLDEN) + QWord(aStream) * GOLDEN);
    end;

begin
    FillChar(aVoice, SizeOf(aVoice), 0);
    aVoice.Fcolor := aColor;
    aVoice.Fkind := aKind;
    aVoice.Fears := aEars;
    aVoice.FkeyA := streamKey(1);
    aVoice.FkeyB := streamKey(2);
    aVoice.FkeyWaveL := streamKey(3);
    if aEars = neSeparate then
        aVoice.FkeyWaveR := streamKey(4)
    else
        aVoice.FkeyWaveR := aVoice.FkeyWaveL;
end;

procedure noiseVoiceAdvance(var aVoice: TNoiseVoice; aRate: Double);
begin
    // Две половины на волну, aRate волн в минуту.
    Inc(aVoice.Fwave, Round(aRate * 2 / 60 * NOISE_UPDATE_PERIOD / NOISE_SAMPLE_RATE * NOISE_WAVE_UNIT));
end;

procedure noiseVoiceSeek(var aVoice: TNoiseVoice; aFrame: Int64);
var
    a, b: Double;
begin
    // От сетки до aFrame — те же шаги, что в полном рендере; на самой сетке их делает первый отсчёт.
    aVoice.Fframe := aFrame and not Int64(NOISE_GRID_FRAMES - 1);
    if aVoice.Fframe = aFrame then
        Exit;
    noiseVoiceWarmUp(aVoice);
    while aVoice.Fframe < aFrame do
        noiseVoiceStep(aVoice, a, b);
end;

procedure noiseVoiceControl(var aVoice: TNoiseVoice; aFlow, aRate, aWidth: Double);
const
    DB_TO_EXP: Double = 0.11512925464970228420;     // ln(10) / 20

    procedure earGains(aWave: Double; out aGain, aHigh: Double);
    begin
        aGain := gLevel[aVoice.Fcolor];
        aHigh := 1;
        if aVoice.Fkind <> nfBrightness then
            aGain := aGain * Exp(-NOISE_FLOW_LOUDNESS_DB * DB_TO_EXP * aWave);
        if aVoice.Fkind <> nfLoudness then
            aHigh := Exp(-NOISE_FLOW_BRIGHTNESS_DB * DB_TO_EXP * aWave);
    end;

var
    position, angle: Double;
begin
    position := aVoice.Fwave / NOISE_WAVE_UNIT;
    earGains(noiseWave(aVoice.FkeyWaveL, position) * aFlow / 100, aVoice.FgainL, aVoice.FhighL);
    if aVoice.Fears = neSeparate then
        earGains(noiseWave(aVoice.FkeyWaveR, position + NOISE_EAR_SHIFT) * aFlow / 100, aVoice.FgainR, aVoice.FhighR)
    else
    begin
        aVoice.FgainR := aVoice.FgainL;
        aVoice.FhighR := aVoice.FhighL;
    end;

    // Сходство ушей — cos(2*angle), сумма мощностей от ширины не зависит.
    angle := aWidth / 100 * (Pi / 4);
    aVoice.FmixA := Cos(angle);
    aVoice.FmixB := Sin(angle);

    noiseVoiceAdvance(aVoice, aRate);
end;

procedure noiseVoiceSample(var aVoice: TNoiseVoice; out aSampleL, aSampleR: Double);
var
    a, b, low: Double;
begin
    if (aVoice.Fframe and (NOISE_GRID_FRAMES - 1)) = 0 then
        noiseVoiceWarmUp(aVoice);
    noiseVoiceStep(aVoice, a, b);

    // Низ и весь звук раскладываются по ушам одинаково, поэтому память фильтров от ширины не зависит.
    a := a * aVoice.FmixA;
    b := b * aVoice.FmixB;
    low := aVoice.FfilterA.low * aVoice.FmixA + aVoice.FfilterB.low * aVoice.FmixB;
    aSampleL := aVoice.FgainL * (low + aVoice.FhighL * (a + b - low));
    low := aVoice.FfilterA.low * aVoice.FmixA - aVoice.FfilterB.low * aVoice.FmixB;
    aSampleR := aVoice.FgainR * (low + aVoice.FhighR * (a - b - low));
end;

{ Уровень цвета выводится из самого фильтра: мощность шума на выходе — мощность на входе (1/3 у
  равномерного от -1 до 1), умноженная на сумму квадратов отклика фильтра на единичный толчок. }
procedure initLevels;
var
    color: TNoiseColor;
    filter: TNoiseFilter;
    i: Integer;
    energy: Double;
begin
    for color := Low(TNoiseColor) to High(TNoiseColor) do
    begin
        FillChar(filter, SizeOf(filter), 0);
        energy := Sqr(noiseColorStep(color, filter, 1));
        for i := 1 to NOISE_WARMUP_FRAMES do
            energy := energy + Sqr(noiseColorStep(color, filter, 0));
        gLevel[color] := High(SmallInt) * Exp(NOISE_LEVEL_DB[color] / 20 * Ln(10)) / Sqrt(energy / 3);
    end;
end;

initialization
    gSplitFactor := 1 - Exp(-2 * Pi * NOISE_SPLIT_HZ / NOISE_SAMPLE_RATE);
    gBrownPole := Exp(-2 * Pi * NOISE_BROWN_HZ / NOISE_SAMPLE_RATE);
    initLevels;

end.
