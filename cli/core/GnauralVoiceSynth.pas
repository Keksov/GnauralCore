{ The random generator, the pink noise filter and the water and rain voices are
  converted to Pascal from BinauralBeat.c and BinauralBeat.h of Gnaural 1.0.20110606,
  Copyright (C) 2008 Bret Logan, LGPL-2.1-or-later and GPL-2.0-or-later,
  https://sourceforge.net/projects/gnaural/ ; changed since 2026. This unit: GPL-3.0-or-later, see
  LICENSE and THIRD_PARTY.md. }
unit GnauralVoiceSynth;

{$mode objfpc}{$H+}

interface

uses
    Math,
    GnauralPcmSource,
    GnauralNoiseVoice;

const
    BB_AUDIOSAMPLERATE      = 44100;
    BB_TWO_PI               = 6.2831853071795864769252866;
    BB_SAMPLE_FACTOR        = BB_TWO_PI / BB_AUDIOSAMPLERATE;
    BB_SIN_SCALER           = $3FFF;
    BB_UPDATE_PERIOD        = 16;
    BB_DROPLEN              = 8192;
    BB_RAINLEN              = 44;

type
    { GRS-D6 (gnaural-render-speed): the pink-noise generator is a value, not a global — every synth owns
      one, so a copy of the synth can replay its stretch of the stream in its own thread. }
    TBbRand = record
        mcgn, srgn          : LongWord;
    end;

    TWaterdrop = record
        count               : Single;
        decrement           : Single;
        stereoMix           : Single;
    end;

    TVoiceSynthState = record
        FcurEntry           : Integer;
        FnoiseL             : Integer;
        FnoiseR             : Integer;
        FdropCount          : Integer;
        FwaterMixL          : Integer;
        FwaterMixR          : Integer;
        FphaseSampleCount   : Integer;
        FphaseSampleCountStart : Integer;
        FphaseFlag          : Integer;
        FcurVolL            : Double;
        FcurVolR            : Double;
        FcurBasefreq        : Double;
        FcurBeatfreq        : Double;
        FphaseEnvelope      : Double;
        FsinPosL            : Double;
        FsinPosR            : Double;
        FcurBeatfreqLfactor : Double;
        FcurBeatfreqRfactor : Double;
        // sam-voice: голос SAM держит те же две фазы, но это НЕСУЩАЯ (FsinPosL, шаг Lfactor) и
        // КАЧАНИЕ (FsinPosR, шаг Rfactor). FcurSamPhi — размах качания в радианах: половина глубины,
        // потому что уши расходятся в противоположные стороны.
        FcurSamPhi          : Double;
        // noise-voice: всё состояние голоса «Шум»; заполняется только у vtNoise (noiseVoiceInit).
        Fnoise              : TNoiseVoice;
        // Real-time control overrides (written by main thread; read by audio thread)
        FoverrideVolL       : Double;
        FoverrideVolR       : Double;
        FoverrideBasefreq   : Double;
        FoverrideBeatfreq   : Double;
        Fmuted              : LongBool;
        // NP-D40: голос с длительностью прошёл свою последнюю точку, а расписание (его ведёт самый
        // длинный голос) ещё идёт. Такой голос молчит до конца петли так же, как замьюченный:
        // ни апдейта, ни синтеза, ни вклада в сумму. Пишется на каждом тике (fillBuffer).
        Fended              : LongBool;
        // PCM playback. EPM-D2 (engine-pcm-memory): the voice's samples — a mapped WAV or a copy,
        // read only through pcmSourceFrame; Fpcm.FrameCount = 0 is «no data» (was Length(FpcmData)).
        Fpcm                : TPcmSource;
        FpcmPos             : Cardinal;
        Fdrops              : array of TWaterdrop;
        // External stdin voice runtime state (audio thread only):
        FextFromBase        : Double;
        FextToBase          : Double;
        FextFromBeat        : Double;
        FextToBeat          : Double;
        FextFromVolL        : Double;
        FextToVolL          : Double;
        FextFromVolR        : Double;
        FextToVolR          : Double;
        FextGlide           : Cardinal;   // samples remaining in current glide
        FextGlideTotal      : Cardinal;   // total samples for current glide
        FextDurLeft         : Cardinal;   // samples remaining in hold after glide
        FextDurFinite       : LongBool;   // false means infinite/no active finite hold
        FextSeqSeen         : LongInt;    // last seqlock seq the audio thread processed
        // Pending slot - stdin thread writes, audio thread reads (seqlock on x86-64):
        FextPendBase        : Double;
        FextPendBeat        : Double;
        FextPendVolL        : Double;
        FextPendVolR        : Double;
        FextPendGlide       : Cardinal;
        FextPendDur         : Cardinal;
        FextPendSeq         : LongInt;    // even=ready, odd=write-in-progress, 0=none
    end;
    PVoiceSynthState = ^TVoiceSynthState;

{ GRS-D7: the steps below are the ONE place of each formula — the synthesis (GnauralSynth.fillBuffer) and the
  walks that carry the state without sound (the scout, the seeding of a window) call the same ones. }

// A phase moves by one frame: one addition and at most one subtraction of 2*pi.
function phaseStep(aPos, aFactor: Double): Double; inline;

// Binaural: the phase steps of the two ears.
procedure binauralControl(aBasefreq, aBeatfreqHalf: Double; out aFactorL, aFactorR: Double); inline;

// Isochronic: carrier step and the half-period counter. A changed beat rescales the counter in place,
// so the pulse keeps its position inside the half-period.
procedure isoControl(var aState: TVoiceSynthState; aBasefreq, aBeatfreq: Double);

// Isochronic, one frame: the counter (a new half-period flips the flag and restarts the envelope) ...
procedure isoCountStep(var aCount: Integer; aCountStart: Integer; var aFlag: Integer;
    var aEnvelope: Double); inline;
// ... and, after the sample is taken, the envelope.
procedure isoEnvelopeStep(var aEnvelope: Double); inline;

// sam-voice: the control values of a SAM voice — the ONE place where its frequencies and depth become
// phase steps, for the schedule, the stdin voice and the offline renderers alike (SAM-D3, SAM-D4).
procedure samControl(aBasefreq, aBeatfreq, aDepthDeg: Double;
    out aCarrierFactor, aSwingFactor, aPhi: Double); inline;

// Initialize voice state to defaults
procedure initVoiceSynthState(var aState: TVoiceSynthState);

// Seed a generator
procedure bbSeedRand(out aRand: TBbRand; aI1, aI2: LongWord);

// Return a random signed integer in full range
function  bbRand(var aRand: TBbRand): LongInt; inline;

// IR9.1: advance a generator by aCount draws in O(log n), bit-identical to calling bbRand that
// many times. Lets a ranged render start mid-stream without replaying the whole file's draws.
procedure bbRandJump(var aRand: TBbRand; aCount: QWord);

// Low-pass filter: returns filtered value, updating aState in-place
function  bbLoPass(var aState: Integer; aValue: Integer): Integer;

// Generate the global drop-mother waveform arrays (called once)
function  getDropMother: PSmallInt;
function  getRainMother: PSmallInt;

// Initialize per-voice drop array — call after voice type and drop count are known
procedure waterVoiceInit(var aState: TVoiceSynthState; aBeatfreqHalfStart: Double);

// Generate water/rain samples; writes result to aState.FwaterMixL/R
procedure waterStep(var aState: TVoiceSynthState; aMotherArray: PSmallInt; aArrayLen: Integer; aLowcut: Single);

const
    BB_RAND_SEED_1          = 3677;
    BB_RAND_SEED_2          = 127;

var
    // The stream live playback goes on with: a synth takes it when created and leaves it when destroyed, so
    // the noise of the next start does not repeat the previous one. A render to a file creates its only
    // synth in a new process, i.e. always starts from the seeds above.
    GbbRandLive             : TBbRand = (mcgn: BB_RAND_SEED_1; srgn: BB_RAND_SEED_2);

implementation

var
    gDropMother: array of SmallInt;
    gRainMother: array of SmallInt;

function phaseStep(aPos, aFactor: Double): Double; inline;
begin
    Result := aPos + aFactor;
    if Result >= BB_TWO_PI then
        Result := Result - BB_TWO_PI;
end;

procedure binauralControl(aBasefreq, aBeatfreqHalf: Double; out aFactorL, aFactorR: Double); inline;
begin
    aFactorL := (aBasefreq + aBeatfreqHalf) * BB_SAMPLE_FACTOR;
    aFactorR := (aBasefreq - aBeatfreqHalf) * BB_SAMPLE_FACTOR;
end;

procedure isoControl(var aState: TVoiceSynthState; aBasefreq, aBeatfreq: Double);
var
    oldBeatfreq, phaseFactor: Double;
begin
    oldBeatfreq := aState.FcurBeatfreq;
    if aBeatfreq < 0.0001 then
        aBeatfreq := 0.0001;
    aState.FcurBasefreq := aBasefreq;
    aState.FcurBeatfreq := aBeatfreq;
    if Abs(oldBeatfreq - aBeatfreq) > 1e-9 then
    begin
        if aState.FphaseSampleCountStart > 0 then
            phaseFactor := aState.FphaseSampleCount / aState.FphaseSampleCountStart
        else
            phaseFactor := 0;
        aState.FphaseSampleCountStart := Round(BB_AUDIOSAMPLERATE / 2.0 / aBeatfreq);
        aState.FphaseSampleCount := Round(aState.FphaseSampleCountStart * phaseFactor);
    end;
    aState.FcurBeatfreqLfactor := aBasefreq * BB_SAMPLE_FACTOR;
    aState.FcurBeatfreqRfactor := aBasefreq * BB_SAMPLE_FACTOR;
end;

procedure isoCountStep(var aCount: Integer; aCountStart: Integer; var aFlag: Integer;
    var aEnvelope: Double); inline;
begin
    Dec(aCount);
    if aCount < 1 then
    begin
        aCount := aCountStart;
        if aFlag <> 0 then
            aFlag := 0
        else
            aFlag := 1;
        aEnvelope := 0;
    end;
end;

procedure isoEnvelopeStep(var aEnvelope: Double); inline;
begin
    aEnvelope := aEnvelope + 0.01;
    if aEnvelope > 1.0 then
        aEnvelope := 1.0;
end;

procedure bbSeedRand(out aRand: TBbRand; aI1, aI2: LongWord);
begin
    if aI1 = 0 then
        aRand.mcgn := 0
    else
        aRand.mcgn := aI1 or 1;
    if aI2 = LongWord(-1) then
        aI2 := aI1 + 1;
    if aI2 = 0 then
        aRand.srgn := 0
    else
        aRand.srgn := (aI2 and $7FF) or 1;
end;

function bbRand(var aRand: TBbRand): LongInt; inline;
var
    r0, r1: LongWord;
begin
    r0 := aRand.srgn shr 15;
    r1 := aRand.srgn xor r0;
    r0 := r1 shl 17;
    aRand.srgn := r0 xor r1;
    aRand.mcgn := 69069 * aRand.mcgn;
    r1 := aRand.mcgn xor aRand.srgn;
    Result := LongInt(r1);
end;

{*******************************************************************************
* IR9.1 (incremental-resynth) — advance the generator by aCount draws in O(log n).
*
* Rendering only the edited stretch of a schedule means starting mid-stream, and a pink-noise voice
* reads this generator twice per sample. Replaying every draw from the beginning would cost
* the whole file; both halves are jumpable in closed form instead:
*
*   mcgn is a pure multiplicative congruential step, so n steps are 69069^n mod 2^32 — modular
*   exponentiation by squaring.
*
*   srgn's step is XOR and SHIFT only, i.e. LINEAR over GF(2): the 32-bit word is a vector and the
*   step is a 32x32 binary matrix. n steps are that matrix to the n-th power, and a matrix is applied
*   to a vector by XOR-ing the columns its set bits select. The matrix is built by stepping the 32
*   unit vectors through the same code the scalar step uses, so it cannot drift from it.
*
* Exact, not approximate: the result is bit-identical to calling bbRand aCount times.
*******************************************************************************}
procedure bbSrgnStepColumns(out aColumns: array of LongWord);
var
    bit: Integer;
    x, r0, r1: LongWord;
begin
    for bit := 0 to 31 do
    begin
        x := LongWord(1) shl bit;
        r0 := x shr 15;
        r1 := x xor r0;
        r0 := r1 shl 17;
        aColumns[bit] := r0 xor r1;
    end;
end;

function bbSrgnApply(const aColumns: array of LongWord; aValue: LongWord): LongWord;
var
    bit: Integer;
begin
    Result := 0;
    for bit := 0 to 31 do
        if (aValue and (LongWord(1) shl bit)) <> 0 then
            Result := Result xor aColumns[bit];
end;

procedure bbSrgnCompose(const aLeft, aRight: array of LongWord; out aOut: array of LongWord);
var
    bit: Integer;
begin
    { (L*R) applied to e_bit = L(R(e_bit)) — column bit of the product. }
    for bit := 0 to 31 do
        aOut[bit] := bbSrgnApply(aLeft, aRight[bit]);
end;

procedure bbRandJump(var aRand: TBbRand; aCount: QWord);
var
    baseCols, accCols, tmpCols: array[0..31] of LongWord;
    bit: Integer;
    remaining: QWord;
    mulBase, mulAcc: LongWord;
begin
    if aCount = 0 then
        Exit;

    { srgn: identity matrix, then square-and-multiply over the step matrix. }
    for bit := 0 to 31 do
        accCols[bit] := LongWord(1) shl bit;
    bbSrgnStepColumns(baseCols);

    { mcgn: 69069^aCount by the same square-and-multiply, in plain modular arithmetic. }
    mulAcc := 1;
    mulBase := 69069;

    remaining := aCount;
    while remaining > 0 do
    begin
        if (remaining and 1) <> 0 then
        begin
            bbSrgnCompose(baseCols, accCols, tmpCols);
            for bit := 0 to 31 do
                accCols[bit] := tmpCols[bit];
            mulAcc := mulAcc * mulBase;
        end;
        remaining := remaining shr 1;
        if remaining > 0 then
        begin
            bbSrgnCompose(baseCols, baseCols, tmpCols);
            for bit := 0 to 31 do
                baseCols[bit] := tmpCols[bit];
            mulBase := mulBase * mulBase;
        end;
    end;

    aRand.srgn := bbSrgnApply(accCols, aRand.srgn);
    aRand.mcgn := mulAcc * aRand.mcgn;
end;

function bbLoPass(var aState: Integer; aValue: Integer): Integer;
begin
    aState := SarLongInt((aState * 31) + aValue, 5);
    Result := aState;
end;

procedure buildMotherArray(var aArr: array of SmallInt; aPitch: Double);
var
    i, n: Integer;
    p, q, r, s: Double;
begin
    n := Length(aArr);
    p := 0;
    q := 1.0 / aPitch;
    r := 0;
    s := $7FFF / n;
    for i := 0 to n - 1 do
    begin
        aArr[i] := Round(r * sin(p * BB_TWO_PI));
        p := p + q;
        r := r + s;
    end;
end;

function getDropMother: PSmallInt;
begin
    if Length(gDropMother) = 0 then
    begin
        SetLength(gDropMother, BB_DROPLEN);
        buildMotherArray(gDropMother, 600.0);
    end;
    Result := @gDropMother[0];
end;

function getRainMother: PSmallInt;
begin
    if Length(gRainMother) = 0 then
    begin
        SetLength(gRainMother, BB_RAINLEN);
        buildMotherArray(gRainMother, 3.4);
    end;
    Result := @gRainMother[0];
end;

procedure waterVoiceInit(var aState: TVoiceSynthState; aBeatfreqHalfStart: Double);
var
    i, cnt: Integer;
begin
    cnt := Round(aBeatfreqHalfStart * 2);
    if cnt < 2 then cnt := 2;
    if cnt > 100 then cnt := 100;
    aState.FdropCount := cnt;
    SetLength(aState.Fdrops, cnt);
    for i := 0 to cnt - 1 do
    begin
        aState.Fdrops[i].count := 0;
        aState.Fdrops[i].decrement := 1;
        aState.Fdrops[i].stereoMix := 0.5;
    end;
end;

procedure waterStep(var aState: TVoiceSynthState; aMotherArray: PSmallInt; aArrayLen: Integer; aLowcut: Single);
const
    Window = 126;
var
    p, mixL, mixR: Integer;
    drop: TWaterdrop;
    sampleVal: SmallInt;
begin
    if aState.FdropCount = 0 then
        Exit;
    mixL := 0;
    mixR := 0;
    for p := 0 to aState.FdropCount - 1 do
    begin
        drop := aState.Fdrops[p];
        if drop.count >= 0 then
        begin
            sampleVal := (aMotherArray + Round(drop.count))^;
            mixL := mixL + Round(sampleVal * drop.stereoMix);
            mixR := mixR + Round(sampleVal * (1.0 - drop.stereoMix));
            drop.count := drop.count - drop.decrement;
            aState.Fdrops[p] := drop;
        end
        else if aState.FcurBasefreq > (Random * 1.0) then
        begin
            aState.Fdrops[p].count := aArrayLen - 1;
            aState.Fdrops[p].decrement := (Random * Window) + aLowcut;
            aState.Fdrops[p].stereoMix := Random;
        end;
    end;
    aState.FwaterMixL := bbLoPass(aState.FnoiseL, mixL);
    aState.FwaterMixR := bbLoPass(aState.FnoiseR, mixR);
end;

procedure samControl(aBasefreq, aBeatfreq, aDepthDeg: Double;
    out aCarrierFactor, aSwingFactor, aPhi: Double); inline;
begin
    aCarrierFactor := aBasefreq * BB_SAMPLE_FACTOR;
    aSwingFactor := aBeatfreq * BB_SAMPLE_FACTOR;   // one beat = one full swing there and back
    aPhi := aDepthDeg * (BB_TWO_PI / 720.0);        // half the depth, degrees -> radians
end;

procedure initVoiceSynthState(var aState: TVoiceSynthState);
begin
    aState.FcurEntry := 0;
    aState.FnoiseL := 1;
    aState.FnoiseR := 1;
    aState.FdropCount := 0;
    aState.FwaterMixL := 0;
    aState.FwaterMixR := 0;
    aState.FphaseSampleCount := 1;
    aState.FphaseSampleCountStart := 1;
    aState.FphaseFlag := 0;
    aState.FcurVolL := 0;
    aState.FcurVolR := 0;
    aState.FcurBasefreq := 0;
    aState.FcurBeatfreq := 0;
    aState.FphaseEnvelope := 0;
    aState.FsinPosL := 0;
    aState.FsinPosR := 0;
    aState.FcurBeatfreqLfactor := 0;
    aState.FcurBeatfreqRfactor := 0;
    aState.FcurSamPhi := 0;
    FillChar(aState.Fnoise, SizeOf(aState.Fnoise), 0);
    aState.FoverrideVolL := -1;
    aState.FoverrideVolR := -1;
    aState.FoverrideBasefreq := -1;
    aState.FoverrideBeatfreq := -1;
    aState.Fmuted := False;
    aState.Fended := False;
    pcmSourceRelease(aState.Fpcm);
    aState.FpcmPos := 0;
    SetLength(aState.Fdrops, 0);
    aState.FextFromBase    := 0;
    aState.FextToBase      := 0;
    aState.FextFromBeat    := 0;
    aState.FextToBeat      := 0;
    aState.FextFromVolL    := 0;
    aState.FextToVolL      := 0;
    aState.FextFromVolR    := 0;
    aState.FextToVolR      := 0;
    aState.FextGlide       := 0;
    aState.FextGlideTotal  := 0;
    aState.FextDurLeft     := 0;
    aState.FextDurFinite   := False;
    aState.FextSeqSeen     := 0;
    aState.FextPendBase    := 0;
    aState.FextPendBeat    := 0;
    aState.FextPendVolL    := 0;
    aState.FextPendVolR    := 0;
    aState.FextPendGlide   := 0;
    aState.FextPendDur     := 0;
    aState.FextPendSeq     := 0;
end;

end.
