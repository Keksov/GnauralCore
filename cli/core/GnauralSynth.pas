unit GnauralSynth;

{$mode objfpc}{$H+}

interface

uses
    SysUtils, Classes, Math, SyncObjs,
    GnauralSchedule,
    GnauralVoiceSynth,
    GnauralNoiseVoice,
    GnauralPcmSource,
    GnauralPulse;

type

    { EPM-D4 (engine-pcm-memory, владелец 2026-12-07 «Делаем оба пункта»): какие PCM-голоса получают
      звук при создании синтезатора. Решает СОЗДАТЕЛЬ — он знает, будет ли заглушка меняться:
        plpAllVoices  — живое проигрывание (stdin, gctMuteVoice снимает заглушку на лету без пересборки):
                        отображаются все, чтобы включённый голос звучал сразу и аудиопоток не открывал
                        файлов (отображение частной памяти не тратит);
        plpSkipMuted  — рендер в файл (-o, полный и --range): заглушки неизменны всю жизнь процесса, и
                        заглушённый голос файл не открывает вовсе — синтез его и так не трогает. }
    TPcmLoadPolicy = (plpAllVoices, plpSkipMuted);

    // Where a render to a file puts its next aFrames stereo 16-bit frames; raises when it cannot.
    TFrameSink = procedure(aSamples: Pointer; aFrames: Integer) of object;

    { GRS-D6 (gnaural-render-speed): drops and rain draw from the RTL's Random, whose use depends on what
      it returned, so only one walk may move them. A render by time lets the scout do it and write the
      result of every update down (wmRecord); the synths of the segments read it (wmReplay). }
    TWaterMode = (wmPlay, wmRecord, wmReplay);
    TWaterTape = array of LongInt;          // FwaterMixL, FwaterMixR per update and voice

    {***************************************************************************
     * TGnauralSynth
     ***************************************************************************}
    TGnauralSynth = class
private
    Fschedule               : TGnauralSchedule;
    FvoiceStates            : array of TVoiceSynthState;
    FvoiceCount             : Integer;
    FupdatePeriod           : Integer;
    FcurrentSampleCount     : Cardinal;
    FcurrentLoop            : Integer;
    FtotalSamples           : Cardinal;
    Fcompleted              : LongBool;
    // NP-D20 (new-project, владелец 2026-09-16): БЮДЖЕТ ОФЛАЙН-РЕНДЕРА для расписания, у которого
    // своего конца нет (--fallback-duration). 0 — бюджета нет, всё как прежде.
    //
    // Это сознательно НЕ условие завершения: выставить Fcompleted посреди fillBuffer значило бы
    // залить тишиной все кадры этого же вызова после пересечения границы (счётчик двигается раз в
    // BB_UPDATE_PERIOD кадров, так что «хвост» до 15 кадров звучал бы пустотой). Бюджетом владеют
    // ПИСАТЕЛИ файла: они просто перестают просить кадры — и длина выходит ровно заказанная.
    FrenderLimitFrames      : Int64;
    // Immutable after Create (from schedule):
    FstereoSwap             : Boolean;
    // NP-D40 (new-project, владелец 2026-09-24: «Короткий замолкает»). Петля расписания кончается,
    // когда кончился САМЫЙ ДЛИННЫЙ голос с длительностью: FloopEndFrame — максимум absoluteEnd
    // последних entries по голосам hasDuration (ровно Round(TotalTime * 44100), то есть
    // FtotalSamples). Голос короче молчит от своей последней точки до конца петли (Fended).
    // FfirstTimedVoice — первый по порядку голос hasDuration, -1 если таких нет (NP-D20: конца нет).
    // Решение «петля кончилась» принимается на ЕГО периодическом апдейте — ровно там, где до NP-D40
    // его принимал первый же кончившийся голос у расписания из голосов равной длины; так рендер
    // такого расписания остаётся прежним байт в байт (голоса ДО него — одноточечные/пустые/external
    // — видят старый счётчик на тике перехода, как и видели).
    FloopEndFrame           : Cardinal;
    FfirstTimedVoice        : Integer;
    // Real-time control fields (lock-free on x86-64 via alignment):
    Fpaused                 : LongBool;
    FseekTarget             : Int64;
    FmasterVolLeft          : Double;
    FmasterVolRight         : Double;
    // EPM-D6 (engine-pcm-memory): how the PCM voices got their samples, for the line a render to a
    // file prints at its end. Counted once, in initVoiceStates; a voice with no data counts nowhere.
    FpcmMappedCount         : Integer;
    FpcmCopiedCount         : Integer;
    FpcmSkippedCount        : Integer;
    FpcmLoadPolicy          : TPcmLoadPolicy;
    // GRS-D6 (gnaural-render-speed): the generator all pink-noise voices of this synth draw from, in
    // voice order. Taken from the live stream (GbbRandLive) and returned to it on destruction.
    Frand                   : TBbRand;
    FwaterMode              : TWaterMode;
    FwaterTape              : TWaterTape;
    FwaterTapePos           : Integer;
    // Scout only: the voices that share a generator, ascending (scoutAdvance).
    FsharedVoices           : array of Integer;
    // A worker's copy of another synth (CreateSegmentVoice).
    FisSegmentVoice         : Boolean;
    // SLW-D7: fillBuffer writes here the PCM voice it is about to read — a cell of the pulse in a render
    // by segments, FreadingNobody otherwise.
    FreadingVoice           : PLongInt;
    FreadingNobody          : LongInt;

private
    procedure   externalTick(aV: Integer; aVoice: TVoice);
    procedure   voiceTick(aV: Integer; aVoice: TVoice);
    procedure   initVoiceStates;
    procedure   resetAllVoiceEntries;
    procedure   seedVoicePhasesAt(aStartFrame: Int64);
    // IR9.2: position the pink-noise generator + each pink voice's low-pass at aStartFrame.
    procedure   seedNoiseStateAt(aStartFrame: Int64);
    procedure   waterTick(aV: Integer; aMother: PSmallInt; aLength: Integer; aLowcut: Single);
    // Rendering by time (GRS-D4), see scoutVoice.
    constructor CreateSegmentVoice(aScout: TGnauralSynth);
    procedure   copyStateFrom(aScout: TGnauralSynth);
    procedure   rebuildNoiseFilters;
    procedure   swapWaterTape(aOther: TGnauralSynth);
    procedure   scoutVoice(aV: Integer; aCount: Cardinal; aTicks: Integer);
    procedure   scoutAdvance(aFrames: Integer);
    function    finishFrame: Int64;
    function    segmentedFrames(aThreads: Integer): Int64;
    procedure   renderSegments(aSink: TFrameSink; aThreads: Integer; aStart, aEnd: Int64);
    function    renderOfflineWindow(aStream: TStream; aThreads: Integer;
                    aStartFrame, aEndFrame: Int64;
                    out aFirstFrame, aFrameCount: Int64): Boolean;

public
    constructor Create(aSchedule: TGnauralSchedule; aPcmLoadPolicy: TPcmLoadPolicy);
    destructor  Destroy; override;

    // Called from PortAudio callback thread; fills aOutput with 16-bit stereo PCM
    procedure   fillBuffer(aOutput: Pointer; aFrameCount: Cardinal);

    // Real-time control — safe to call from any thread
    procedure   pause;
    procedure   resume;
    function    isPaused: Boolean;
    procedure   seek(aTimeSeconds: Double);
    procedure   setMasterVolume(aVolLeft, aVolRight: Double);
    procedure   muteVoice(aVoiceIndex: Integer; aMuted: Boolean);
    procedure   setVoiceBeatFreq(aVoiceIndex: Integer; aBeatFreq: Double);
    procedure   setVoiceBaseFreq(aVoiceIndex: Integer; aBaseFreq: Double);
    procedure   setVoiceVolume(aVoiceIndex: Integer; aVolL, aVolR: Double);
    // External stdin entry push - safe to call from any thread
    procedure   pushExternalEntry(aVoiceIndex: Integer;
                    aBaseFreq, aBeatFreq, aVolL, aVolR: Double;
                    aTransitionTimeSec, aDurationSec: Double);
    function    getPlaybackPosition: Double;
    function    getCurrentLoop: Integer;
    function    isCompleted: Boolean;
    function    getVoiceCount: Integer;

    // NP-D20: сколько рендерить у расписания, у которого своего конца нет. Значение приходит
    // флагом CLI --fallback-duration (длительность из Настроек «Новый проект», NP-D16) и только
    // для офлайн-рендера: живое воспроизведение такого расписания идёт до остановки.
    procedure   setRenderLimitSeconds(aSeconds: Double);
    property    RenderLimitFrames: Int64 read FrenderLimitFrames;

    // SLW-D7 (score-levels-wait): how many frames a whole render to a file writes — the pulse's
    // total. The writers stop on isCompleted after a whole 4096-frame chunk (or on the budget of
    // --fallback-duration), so this is the chunk count up to the completion frame of the last loop,
    // not TotalTime * 44100. -1 = no end (a schedule without duration and without a budget).
    function    plannedRenderFrames: Int64;
    // SLW-D7: the pulse's text for voice aV — its index, id and description (a PCM voice's clip).
    function    pulseVoiceName(aV: Integer): string;

    // EPM-D6: PCM voices whose samples are a mapped WAV / a private copy / not loaded (muted).
    property    PcmMappedCount: Integer read FpcmMappedCount;
    property    PcmCopiedCount: Integer read FpcmCopiedCount;
    property    PcmSkippedCount: Integer read FpcmSkippedCount;

    // A whole render to a file, bit-identical on any number of threads (GRS-D3, GRS-D4).
    procedure   renderToSink(aSink: TFrameSink; aThreads: Integer);

    // PS2.1 (synth-parallel-render): offline-only. canRenderParallel = single-loop && all voices
    // binaural/PCM/SAM/«Шум» (their update is decoupled from per-sample state).
    function    canRenderParallel: Boolean;
    // IR9.2: which schedules can be rendered BY RANGE — a different question from canRenderParallel
    // (see the implementation). Adds pink noise, which cannot be voice-parallel but can be sought.
    function    canRenderRange: Boolean;

    // IR2.1 (incremental-resynth): render ONLY the frames a schedule edit can have changed, instead
    // of the whole timeline, with the state at aStartFrame seeded exactly:
    // for the canRenderParallel voice set the only per-sample accumulator is the binaural phase, and
    // everything else (entry walk, interpolation factor, PCM position) is a closed-form function of
    // the absolute frame index. Output is byte-identical to the matching slice of a full render —
    // required, because the spliced WAV is also what the audio player and the exporter hand out.
    // aStartFrame is snapped DOWN and aEndFrame UP to the 16-frame update-tick grid, and a window
    // that reaches the completion/wrap tail is extended to the end of the render; aFirstFrame /
    // aFrameCount report what was actually written. False = the ranged path does not apply (caller
    // renders in full).
    function    renderOfflineRange(aStream: TStream; aThreads: Integer;
                    aStartFrame, aEndFrame: Int64;
                    out aFirstFrame, aFrameCount: Int64): Boolean;
    // IR9.2: the ranged path for schedules the voice-parallel renderer cannot take (pink noise).
    // Byte-identical to the SEQUENTIAL full render, which is what those schedules produce.
    function    renderSequentialWindow(aStream: TStream;
                    aStartFrame, aEndFrame: Int64;
                    out aFirstFrame, aFrameCount: Int64): Boolean;
    end;

implementation

{$inline on}

{*******************************************************************************
* voiceEndFrame (NP-D40) — кадр конца голоса с длительностью: absoluteEnd его последнего entry.
* Голос «кончился» на тике, где счётчик кадров СТРОГО больше этого числа, — то же сравнение, каким
* обход entries до NP-D40 объявлял конец расписания. Одно определение на последовательный рендер,
* параллельный и оба посева состояния, чтобы они не разошлись. Звать только для hasDuration.
*******************************************************************************}
function voiceEndFrame(aVoice: TVoice): Cardinal; inline;
begin
    Result := aVoice.entryAt(aVoice.EntryCount - 1)^.absoluteEnd;
end;

{*******************************************************************************
* entryWalk / entryFactor (GRS-D7) — the entry the voice is in at frame aCount of the loop, walking from
* aIndex, and how far inside it. The walk stops at the last entry: leaving it means the voice has ended
* (NP-D40), not the loop. Shared by the synthesis and by the walks that carry the state without sound.
*******************************************************************************}
function entryWalk(aVoice: TVoice; aIndex: Integer; aCount: Cardinal): Integer; inline;
begin
    while (aIndex > 0) and (aCount < aVoice.entryAt(aIndex)^.absoluteStart) do
        Dec(aIndex);
    while (aIndex < aVoice.EntryCount - 1) and (aCount > aVoice.entryAt(aIndex)^.absoluteEnd) do
        Inc(aIndex);
    Result := aIndex;
end;

function entryFactor(aEntry: PScheduleEntry; aCount: Cardinal): Double; inline;
begin
    if aEntry^.duration > 0 then
        Result := (aCount - aEntry^.absoluteStart) / (aEntry^.duration * BB_AUDIOSAMPLERATE)
    else
        Result := 0;
end;

{ TGnauralSynth }

constructor TGnauralSynth.Create(aSchedule: TGnauralSchedule; aPcmLoadPolicy: TPcmLoadPolicy);
var
    v: Integer;
begin
    inherited Create;
    FpcmLoadPolicy := aPcmLoadPolicy;
    Frand := GbbRandLive;
    FreadingVoice := @FreadingNobody;
    Fschedule := aSchedule;
    FvoiceCount := aSchedule.VoiceCount;
    FupdatePeriod := 1;
    FcurrentSampleCount := 0;
    FcurrentLoop := aSchedule.LoopCount;
    FtotalSamples := Round(aSchedule.TotalTime * BB_AUDIOSAMPLERATE);
    FrenderLimitFrames := 0;
    Fcompleted := False;
    Fpaused := False;
    FseekTarget := -1;
    FmasterVolLeft := aSchedule.OverallVolLeft;
    FmasterVolRight := aSchedule.OverallVolRight;
    FstereoSwap := aSchedule.StereoSwap;
    // NP-D40: конец петли — по самому длинному голосу с длительностью (см. объявление).
    FloopEndFrame := 0;
    FfirstTimedVoice := -1;
    for v := 0 to FvoiceCount - 1 do
        if aSchedule.getVoice(v).hasDuration then
        begin
            if FfirstTimedVoice < 0 then
                FfirstTimedVoice := v;
            if voiceEndFrame(aSchedule.getVoice(v)) > FloopEndFrame then
                FloopEndFrame := voiceEndFrame(aSchedule.getVoice(v));
        end;
    SetLength(FvoiceStates, FvoiceCount);
    SetLength(FsharedVoices, FvoiceCount);
    initVoiceStates;
end;

destructor TGnauralSynth.Destroy;
var
    v: Integer;
begin
    for v := 0 to FvoiceCount - 1 do
    begin
        // EPM-D1/EPM-D7: unmaps the view and closes the file the voice held for the whole process.
        pcmSourceRelease(FvoiceStates[v].Fpcm);
        SetLength(FvoiceStates[v].Fdrops, 0);
    end;
    SetLength(FvoiceStates, 0);
    if not FisSegmentVoice then
        GbbRandLive := Frand;
    inherited Destroy;
end;

procedure TGnauralSynth.initVoiceStates;
var
    v: Integer;
    voice: TVoice;
    e0: TScheduleEntry;
    beatfreqHalf: Double;
begin
    FpcmMappedCount := 0;
    FpcmCopiedCount := 0;
    FpcmSkippedCount := 0;
    for v := 0 to FvoiceCount - 1 do
    begin
        initVoiceSynthState(FvoiceStates[v]);
        FvoiceStates[v].Fmuted := Fschedule.getVoice(v).Mute;

        voice := Fschedule.getVoice(v);
        if voice.EntryCount > 0 then
            e0 := voice.getEntry(0)
        else
            FillChar(e0, SizeOf(e0), 0);

        if (voice.VoiceType = vtWaterdrops) or (voice.VoiceType = vtRain) then
            waterVoiceInit(FvoiceStates[v], e0.beatfreqHalfStart);

        // Isochronic: pre-initialize phase counter
        if (voice.VoiceType = vtIsoPulse) or (voice.VoiceType = vtIsoPulseAlt) then
        begin
            if e0.beatfreqHalfStart * 2 > 0.0001 then
            begin
                FvoiceStates[v].FphaseSampleCountStart := Round(BB_AUDIOSAMPLERATE / 2 / (e0.beatfreqHalfStart * 2));
                FvoiceStates[v].FphaseSampleCount := FvoiceStates[v].FphaseSampleCountStart;
            end;
        end;

        // PCM: the voice's samples (EPM-D1: a WAV is mapped, not copied; EPM-D3: anything else is
        // copied as before). EPM-D6: the per-voice line names how — mapped / copied / skipped.
        // EPM-D4: in a render to a file a muted voice gets no samples and its file is not even opened
        // (no FileExists either) — fillBuffer and the parallel path never touch a muted voice.
        if (voice.VoiceType = vtPCM) and (voice.AudioFilePath <> '') and voice.Mute
            and (FpcmLoadPolicy = plpSkipMuted) then
        begin
            Inc(FpcmSkippedCount);
            // SLW-D7: stdout of a render to a file goes through the one writer — the pulse is
            // already running while the clips load, and a line of it must not land inside this one.
            stdoutLine('  PCM skipped (muted): ' + voice.AudioFilePath);
        end
        else if (voice.VoiceType = vtPCM) and (voice.AudioFilePath <> '') then
        begin
            // SLW-D7: the clip being loaded is what the pulse names; a loaded clip is a unit of work.
            pulseWhat('clip ' + voice.AudioFilePath);
            try
                pcmSourceLoad(FvoiceStates[v].Fpcm, voice.AudioFilePath);
                if FvoiceStates[v].Fpcm.FrameCount > 0 then
                begin
                    FvoiceStates[v].FpcmPos := 0;
                    if FvoiceStates[v].Fpcm.Mode = pcmMapped then
                        Inc(FpcmMappedCount)
                    else
                        Inc(FpcmCopiedCount);
                    stdoutLine('  PCM ' + pcmSourceModeName(FvoiceStates[v].Fpcm.Mode) + ': ' +
                            voice.AudioFilePath +
                            ' (' + IntToStr(FvoiceStates[v].Fpcm.FrameCount) + ' samples, ' +
                            IntToStr(FvoiceStates[v].Fpcm.FrameCount div BB_AUDIOSAMPLERATE) + 's)');
                end;
            except
                on E: Exception do
                    WriteLn(ErrOutput, '  WARNING: Failed to load PCM file "',
                            voice.AudioFilePath, '": ', E.Message);
            end;
            pulseTick;
        end;

        if voice.VoiceType = vtNoise then
            noiseVoiceInit(FvoiceStates[v].Fnoise, voice.Id, voice.NoiseColor, voice.NoiseFlowKind, voice.NoiseFlowEars);

        // External stdin voice: seed state from XML initial values
        if voice.IsExternalStdin then
        begin
            FvoiceStates[v].FextFromBase   := voice.ExtInitBase;
            FvoiceStates[v].FextToBase     := voice.ExtInitBase;
            FvoiceStates[v].FextFromBeat   := voice.ExtInitBeat;
            FvoiceStates[v].FextToBeat     := voice.ExtInitBeat;
            FvoiceStates[v].FextFromVolL   := voice.ExtInitVolL;
            FvoiceStates[v].FextToVolL     := voice.ExtInitVolL;
            FvoiceStates[v].FextFromVolR   := voice.ExtInitVolR;
            FvoiceStates[v].FextToVolR     := voice.ExtInitVolR;
            FvoiceStates[v].FextGlide      := 0;
            FvoiceStates[v].FextGlideTotal := 0;
            FvoiceStates[v].FextDurLeft    := 0;
            FvoiceStates[v].FextDurFinite  := False;
            FvoiceStates[v].FextSeqSeen    := 0;
            FvoiceStates[v].FextPendSeq    := 0;
            FvoiceStates[v].FcurVolL       := voice.ExtInitVolL;
            FvoiceStates[v].FcurVolR       := voice.ExtInitVolR;
            if voice.VoiceType = vtBinaural then
            begin
                beatfreqHalf := voice.ExtInitBeat / 2;
                FvoiceStates[v].FcurBasefreq        := voice.ExtInitBase;
                FvoiceStates[v].FcurBeatfreq        := voice.ExtInitBeat;
                FvoiceStates[v].FcurBeatfreqLfactor := (voice.ExtInitBase + beatfreqHalf) * BB_SAMPLE_FACTOR;
                FvoiceStates[v].FcurBeatfreqRfactor := (voice.ExtInitBase - beatfreqHalf) * BB_SAMPLE_FACTOR;
            end
            else if voice.VoiceType = vtSam then
            begin
                FvoiceStates[v].FcurBasefreq := voice.ExtInitBase;
                FvoiceStates[v].FcurBeatfreq := voice.ExtInitBeat;
                samControl(voice.ExtInitBase, voice.ExtInitBeat, voice.ExtInitSamDepth,
                    FvoiceStates[v].FcurBeatfreqLfactor, FvoiceStates[v].FcurBeatfreqRfactor,
                    FvoiceStates[v].FcurSamPhi);
            end
            else if (voice.VoiceType = vtIsoPulse) or (voice.VoiceType = vtIsoPulseAlt) then
            begin
                // Seed phase counter so the pulse generator starts at the correct
                // period; without this it defaults to 1 sample (full-rate distortion).
                if voice.ExtInitBeat > 0.0001 then
                begin
                    FvoiceStates[v].FphaseSampleCountStart :=
                        Round(BB_AUDIOSAMPLERATE / 2 / voice.ExtInitBeat);
                    FvoiceStates[v].FphaseSampleCount :=
                        FvoiceStates[v].FphaseSampleCountStart;
                end;
            end;
        end;
    end;
end;

procedure TGnauralSynth.resetAllVoiceEntries;
var
    v: Integer;
begin
    for v := 0 to FvoiceCount - 1 do
        FvoiceStates[v].FcurEntry := 0;
end;

{*******************************************************************************
* seedVoicePhasesAt (IR2.1) — bring the voice states to their exact values at aStartFrame without
* synthesizing the audio before it, so a ranged render starts where a full render would have been.
*
* Within the canRenderParallel voice set (single-loop, binaural/PCM/SAM/«Шум» only) the ONLY state carried
* sample by sample is the phase pair FsinPosL/R of a binaural or SAM voice and, in a «Шум» voice, its frame,
* wave and filters (GnauralNoiseVoice, below); everything else parRenderVoice needs it
* recomputes from the absolute frame index at each 16-frame tick — the entry walk is bidirectional,
* the interpolation factor is (csc - absoluteStart)/duration, and the PCM position is
* csc - absoluteStart. So PCM voices need no seeding at all and the entry index does not either.
*
* The phase is replayed with the SAME expressions as parRenderVoice (control) and synthVoiceSample
* (per-sample advance + wrap), because bit-exactness is the whole point: `pos := pos + factor` and
* the single conditional 2*pi subtraction are floating-point steps whose result depends on being
* performed exactly this many times, in exactly this order. What is skipped is sin() and the mixing
* — not the state arithmetic. Muted voices are skipped: fillBuffer freezes their state entirely.
*
* A «Шум» voice (noise-voice NV-D11, NV-D12, NV-D25) has one integer per tick to replay — the wave; its noise is
* a function of the frame, and its filters are rebuilt from the grid before aStartFrame.
*
* Cost is ~2 double additions per frame per BINAURAL voice (ForestMeditation: one such voice), which
* is roughly two orders of magnitude cheaper than synthesizing the skipped audio.
*******************************************************************************}
procedure TGnauralSynth.seedVoicePhasesAt(aStartFrame: Int64);
const
    { SLW-D7: a chunk at the end of a 4-hour schedule replays ~660 million frames per binaural voice
      here before its first block; the pulse gets a unit of work every 2^16 ticks (~1 M frames). }
    SEED_TICKS_PER_PULSE = 65536;
var
    v, ce, j: Integer;
    csc: Cardinal;
    voice: TVoice;
    st: PVoiceSynthState;
    tick, ticks, playedFrames: Int64;
    entry: PScheduleEntry;
    isStaticVoice: Boolean;
    facL, facR, factor, bfreq, bhalf, phi: Double;
begin
    if aStartFrame <= 0 then
        Exit;
    ticks := aStartFrame div BB_UPDATE_PERIOD;
    for v := 0 to FvoiceCount - 1 do
    begin
        st := @FvoiceStates[v];
        if st^.Fmuted then
            Continue;
        voice := Fschedule.getVoice(v);
        // NP-D19: молчащий голос fillBuffer не синтезирует вовсе — значит и фазе его сеять нечего
        // (она никогда не двигалась). Это ровно тот же пропуск, что у замьюченного выше.
        // sam-voice: у голоса SAM те же два накопителя (несущая и качание), шаг и заворот те же.
        if not (voice.VoiceType in [vtBinaural, vtSam, vtNoise]) or voice.isSilent or voice.IsExternalStdin then
            Continue;
        // NP-D19: голос без длительности держит entry 0 всё расписание — обход entries ему не
        // положен (иначе при двух entry с duration="0" посев ушёл бы на entry 1, а fillBuffer
        // остался бы на нулевом). entryFactor сам даёт 0, то есть ровно те значения,
        // которые держит fillBuffer.
        isStaticVoice := voice.isStatic;

        ce := st^.FcurEntry;
        if isStaticVoice then
            ce := 0;
        pulseWhat('seed phase ' + pulseVoiceName(v));
        playedFrames := aStartFrame;
        for tick := 0 to ticks - 1 do
        begin
            if (tick mod SEED_TICKS_PER_PULSE) = SEED_TICKS_PER_PULSE - 1 then
                pulseTick;
            csc := Cardinal(tick * BB_UPDATE_PERIOD);
            // NP-D40: с тика, где голос прошёл свою последнюю точку, fillBuffer его больше не
            // синтезирует — фаза замирает. Перехода петли до aStartFrame нет (ranged-путь только
            // для одной петли, и окно лежит внутри неё). Замереть она должна точно: на кадре завершения
            // счётчик уже обнулён, и fillBuffer играет этим голосом ещё один отсчёт.
            if (not isStaticVoice) and (csc > voiceEndFrame(voice)) then
            begin
                playedFrames := csc;
                Break;
            end;
            if not isStaticVoice then
                ce := entryWalk(voice, ce, csc);
            entry := voice.entryAt(ce);
            factor := entryFactor(entry, csc);
            if voice.VoiceType = vtNoise then
            begin
                noiseVoiceAdvance(st^.Fnoise, entry^.noiseFlowRateStart + entry^.noiseFlowRateSpread * factor);
                Continue;
            end;
            bfreq := entry^.basefreqStart + entry^.basefreqSpread * factor;
            bhalf := entry^.beatfreqHalfStart + entry^.beatfreqHalfSpread * factor;
            // Глубина фазу не копит, поэтому посеву она не нужна: phi здесь — выброшенный выход.
            if voice.VoiceType = vtSam then
                samControl(bfreq, bhalf * 2, 0, facL, facR, phi)
            else
                binauralControl(bfreq, bhalf, facL, facR);

            for j := 1 to BB_UPDATE_PERIOD do
            begin
                st^.FsinPosL := phaseStep(st^.FsinPosL, facL);
                st^.FsinPosR := phaseStep(st^.FsinPosR, facR);
            end;
        end;
        st^.FcurEntry := ce;
        if voice.VoiceType = vtNoise then
            noiseVoiceSeek(st^.Fnoise, playedFrames);
        pulseTick;
    end;
end;

{*******************************************************************************
* IR9.2 — put the pink-noise generator and every pink voice's low-pass filter into exactly the
* state a full render reaches at aStartFrame.
*
* Two facts make this exact rather than approximate:
*
*   The generator is consumed at a FIXED rate. Only pink voices read it (canRenderRange refuses
*   water/rain, whose consumption is data-dependent), each takes two draws per sample, and a muted
*   voice is skipped whole — so the draw count before a frame is a plain product. bbRandJump then
*   positions the stream in O(log n) instead of replaying the file.
*
*   The low-pass FORGETS its past. It is `state := (state*31 + value) shr 5` in integers, so the gap
*   between two trajectories fed the same values shrinks by 31/32 per sample and, being an integer,
*   reaches exactly 0 within a few hundred samples. Replaying a short warm-up therefore yields the
*   true state, not a close one. The warm-up replays the draws in the same voice order the per-sample
*   loop uses, because the voices share one stream and the order decides who gets which value.
*******************************************************************************}
procedure TGnauralSynth.seedNoiseStateAt(aStartFrame: Int64);
const
    { (31/32)^k drops an initial state below 1 after ~350 samples; this is two orders of margin. }
    WARMUP_FRAMES = 4096;
var
    v, s: Integer;
    pink: array of Integer;
    silentFrom: array of Int64;
    pinkCount: Integer;
    warmup, jumpFrames, frame, draws: Int64;
    voice: TVoice;
begin
    SetLength(pink, FvoiceCount);
    SetLength(silentFrom, FvoiceCount);
    pinkCount := 0;
    for v := 0 to FvoiceCount - 1 do
    begin
        if FvoiceStates[v].Fmuted then
            Continue;
        if Fschedule.getVoice(v).VoiceType <> vtPinkNoise then
            Continue;
        // NP-D19: молчащий (без entries) голос fillBuffer не синтезирует, значит из общего
        // генератора он НЕ черпает — и в множитель «два draw на кадр на голос» входить не должен,
        // иначе позиция потока после прыжка разъедется с полным рендером.
        voice := Fschedule.getVoice(v);
        if voice.isSilent then
            Continue;
        pink[pinkCount] := v;
        // NP-D40: голос с длительностью замолкает с тика, где счётчик впервые СТРОГО больше его
        // конца, — это первый кратный BB_UPDATE_PERIOD кадр после конца. С этого кадра fillBuffer
        // его не синтезирует и из общего генератора он больше не черпает. Одноточечный голос
        // (isStatic) не кончается никогда.
        if voice.hasDuration then
            silentFrom[pinkCount] := (Int64(voiceEndFrame(voice)) div BB_UPDATE_PERIOD + 1) * BB_UPDATE_PERIOD
        else
            silentFrom[pinkCount] := High(Int64);
        Inc(pinkCount);
    end;
    if pinkCount = 0 then
        Exit;
    pulseWhat('seed noise');

    warmup := WARMUP_FRAMES;
    if warmup > aStartFrame then
        warmup := aStartFrame;
    jumpFrames := aStartFrame - warmup;

    { Two draws per sample per SOUNDING pink voice, in voice order. Позиция потока — это просто число
      draw-ов до кадра: голос, замолкший на silentFrom (NP-D40), черпал только до него. }
    draws := 0;
    for v := 0 to pinkCount - 1 do
        if silentFrom[v] < jumpFrames then
            Inc(draws, silentFrom[v] * 2)
        else
            Inc(draws, jumpFrames * 2);
    bbRandJump(Frand, QWord(draws));

    for s := 1 to warmup do
    begin
        frame := jumpFrames + s - 1;
        for v := 0 to pinkCount - 1 do
            if frame < silentFrom[v] then
            begin
                bbLoPass(FvoiceStates[pink[v]].FnoiseL, SarLongInt(bbRand(Frand), 15));
                bbLoPass(FvoiceStates[pink[v]].FnoiseR, SarLongInt(bbRand(Frand), 15));
            end;
    end;
    pulseTick;
end;

{*******************************************************************************
* synthVoiceSample — one voice's per-sample stereo synthesis (PS1.1 / PS-D7).
* Extracted verbatim from fillBuffer's per-sample section so the SAME routine is
* reused by the future parallel offline renderer. Pure w.r.t. this voice's state
* (aSt), the synth's generator (aRand, pink noise) + type. Mono mixing, volume
* and accumulation stay in the caller. Advances per-voice per-sample state
* (FsinPosL/R, FpcmPos, iso phase/envelope).
*******************************************************************************}
procedure synthVoiceSample(var aSt: TVoiceSynthState; var aRand: TBbRand; aVoiceType: TVoiceType;
    out aSampleL, aSampleR: Double); inline;
var
    pcmL, pcmR: SmallInt;
    swing: Double;
begin
    aSampleL := 0;
    aSampleR := 0;

    case aVoiceType of
        vtBinaural:
        begin
            aSt.FsinPosL := phaseStep(aSt.FsinPosL, aSt.FcurBeatfreqLfactor);
            aSt.FsinPosR := phaseStep(aSt.FsinPosR, aSt.FcurBeatfreqRfactor);
            aSampleL := sin(aSt.FsinPosL) * BB_SIN_SCALER;
            aSampleR := sin(aSt.FsinPosR) * BB_SIN_SCALER;
        end;

        // sam-voice SAM-D1: L = sin(wt + phi*sin(Wt)), R = sin(wt - phi*sin(Wt)). Меняешь формулу —
        // подними sam:N в VOICE_FORMULAS (GnauralCore/server/gnaural-audible-scope.ts, SAM-D14): версии
        // движка ключ кэша не знает, и без этого сервер отдаст прежний звук за новый.
        vtSam:
        begin
            aSt.FsinPosL := phaseStep(aSt.FsinPosL, aSt.FcurBeatfreqLfactor);
            aSt.FsinPosR := phaseStep(aSt.FsinPosR, aSt.FcurBeatfreqRfactor);
            swing := aSt.FcurSamPhi * sin(aSt.FsinPosR);
            aSampleL := sin(aSt.FsinPosL + swing) * BB_SIN_SCALER;
            aSampleR := sin(aSt.FsinPosL - swing) * BB_SIN_SCALER;
        end;

        vtNoise:
            noiseVoiceSample(aSt.Fnoise, aSampleL, aSampleR);

        vtPinkNoise:
        begin
            aSampleL := bbLoPass(aSt.FnoiseL, SarLongInt(bbRand(aRand), 15));
            aSampleR := bbLoPass(aSt.FnoiseR, SarLongInt(bbRand(aRand), 15));
        end;

        vtPCM:
        begin
            // EPM-D2: the voice's samples only through its source; same bound, same values.
            if aSt.Fpcm.FrameCount > 0 then
            begin
                if aSt.FpcmPos < aSt.Fpcm.FrameCount then
                begin
                    pcmSourceFrame(aSt.Fpcm, aSt.FpcmPos, pcmL, pcmR);
                    aSampleL := pcmL;
                    aSampleR := pcmR;
                    Inc(aSt.FpcmPos);
                end;
            end;
        end;

        vtIsoPulse, vtIsoPulseAlt:
        begin
            aSt.FsinPosL := phaseStep(aSt.FsinPosL, aSt.FcurBeatfreqLfactor);
            aSt.FsinPosR := aSt.FsinPosL;
            isoCountStep(aSt.FphaseSampleCount, aSt.FphaseSampleCountStart, aSt.FphaseFlag, aSt.FphaseEnvelope);

            aSampleL := sin(aSt.FsinPosL) * BB_SIN_SCALER;

            if aSt.FphaseFlag <> 0 then
            begin
                aSampleL := aSampleL * (1.0 - aSt.FphaseEnvelope);
                if aVoiceType = vtIsoPulse then
                    aSampleR := aSampleL
                else
                    aSampleR := sin(aSt.FsinPosR) * BB_SIN_SCALER * aSt.FphaseEnvelope;
            end
            else
            begin
                aSampleL := aSampleL * aSt.FphaseEnvelope;
                if aVoiceType = vtIsoPulse then
                    aSampleR := aSampleL
                else
                    aSampleR := sin(aSt.FsinPosR) * BB_SIN_SCALER * (1.0 - aSt.FphaseEnvelope);
            end;

            isoEnvelopeStep(aSt.FphaseEnvelope);
        end;

        vtWaterdrops, vtRain:
        begin
            // Water is computed in periodic section; reuse cached value
            aSampleL := aSt.FwaterMixL;
            aSampleR := aSt.FwaterMixR;
        end;
    end; // case voice type
end;

{*******************************************************************************
* externalTick — the control update of a voice driven from stdin (seqlock slot, glide, finite hold).
*******************************************************************************}
procedure TGnauralSynth.externalTick(aV: Integer; aVoice: TVoice);
var
    st: PVoiceSynthState;
    basefreq, beatfreqHalf: Double;
    glideFactor: Double;
    extSeq: LongInt;
    extPendBase, extPendBeat, extPendVolL, extPendVolR: Double;
    extPendGlide, extPendDur: Cardinal;
begin
    st := @FvoiceStates[aV];
    // Consume the pending entry (seqlock)
    extSeq := TInterlocked.CompareExchange(st^.FextPendSeq, 0, 0);
    if (extSeq and 1 = 0) and (extSeq <> st^.FextSeqSeen) then
    begin
        // Snapshot pending fields to locals before verifying seq
        ReadWriteBarrier;
        extPendBase  := st^.FextPendBase;
        extPendBeat  := st^.FextPendBeat;
        extPendVolL  := st^.FextPendVolL;
        extPendVolR  := st^.FextPendVolR;
        extPendGlide := st^.FextPendGlide;
        extPendDur   := st^.FextPendDur;
        ReadWriteBarrier;
        // Verify seq unchanged - no torn write during snapshot
        if TInterlocked.CompareExchange(st^.FextPendSeq, 0, 0) = extSeq then
        begin
            st^.FextSeqSeen := extSeq;
            // Capture current interpolated position as new "from"
            if (st^.FextGlideTotal > 0) and (st^.FextGlide > 0) then
            begin
                glideFactor := 1.0 - st^.FextGlide / st^.FextGlideTotal;
                st^.FextFromBase := st^.FextFromBase + (st^.FextToBase - st^.FextFromBase) * glideFactor;
                st^.FextFromBeat := st^.FextFromBeat + (st^.FextToBeat - st^.FextFromBeat) * glideFactor;
                st^.FextFromVolL := st^.FextFromVolL + (st^.FextToVolL - st^.FextFromVolL) * glideFactor;
                st^.FextFromVolR := st^.FextFromVolR + (st^.FextToVolR - st^.FextFromVolR) * glideFactor;
            end
            else
            begin
                // Holding at target — from = current target
                st^.FextFromBase := st^.FextToBase;
                st^.FextFromBeat := st^.FextToBeat;
                st^.FextFromVolL := st^.FextToVolL;
                st^.FextFromVolR := st^.FextToVolR;
            end;
            st^.FextToBase    := extPendBase;
            st^.FextToBeat    := extPendBeat;
            st^.FextToVolL    := extPendVolL;
            st^.FextToVolR    := extPendVolR;
            st^.FextGlideTotal := extPendGlide;
            st^.FextGlide     := extPendGlide;
            st^.FextDurLeft   := extPendDur;
            st^.FextDurFinite := extPendDur > 0;
        end;
        // If seq changed, snapshot was torn - skip this cycle, retry next
    end;

    if not st^.Fmuted then
    begin
        if (st^.FextGlideTotal > 0) and (st^.FextGlide > 0) then
            glideFactor := 1.0 - st^.FextGlide / st^.FextGlideTotal
        else
            glideFactor := 1.0;

        basefreq := st^.FextFromBase + (st^.FextToBase - st^.FextFromBase) * glideFactor;
        beatfreqHalf := (st^.FextFromBeat + (st^.FextToBeat - st^.FextFromBeat) * glideFactor) / 2;
        st^.FcurVolL := st^.FextFromVolL + (st^.FextToVolL - st^.FextFromVolL) * glideFactor;
        st^.FcurVolR := st^.FextFromVolR + (st^.FextToVolR - st^.FextFromVolR) * glideFactor;

        case aVoice.VoiceType of
            vtBinaural:
            begin
                st^.FcurBasefreq := basefreq;
                st^.FcurBeatfreq := beatfreqHalf * 2;
                binauralControl(basefreq, beatfreqHalf, st^.FcurBeatfreqLfactor, st^.FcurBeatfreqRfactor);
            end;
            vtSam:
            begin
                st^.FcurBasefreq := basefreq;
                st^.FcurBeatfreq := beatfreqHalf * 2;
                // SAM-D12: глубина — из <entry>, поток stdin её не меняет.
                samControl(basefreq, beatfreqHalf * 2, aVoice.ExtInitSamDepth,
                    st^.FcurBeatfreqLfactor, st^.FcurBeatfreqRfactor, st^.FcurSamPhi);
            end;
            vtNoise:
                // NV-D21: тоже из <entry>.
                noiseVoiceControl(st^.Fnoise, aVoice.ExtInitNoiseFlow,
                    aVoice.ExtInitNoiseFlowRate, aVoice.ExtInitNoiseWidth);
            vtIsoPulse, vtIsoPulseAlt:
                isoControl(st^, basefreq, beatfreqHalf * 2);
        end;
    end;

    // Advance finite hold: check glide BEFORE decrement so countdown
    // starts only on ticks where glide was already 0 at entry.
    if (st^.FextGlide = 0) and st^.FextDurFinite then
    begin
        if st^.FextDurLeft > Cardinal(BB_UPDATE_PERIOD) then
            Dec(st^.FextDurLeft, BB_UPDATE_PERIOD)
        else
        begin
            st^.FextDurLeft := 0;
            st^.FextDurFinite := False;
            st^.FextFromBase := aVoice.ExtInitBase;
            st^.FextToBase := aVoice.ExtInitBase;
            st^.FextFromBeat := aVoice.ExtInitBeat;
            st^.FextToBeat := aVoice.ExtInitBeat;
            st^.FextFromVolL := aVoice.ExtInitVolL;
            st^.FextToVolL := aVoice.ExtInitVolL;
            st^.FextFromVolR := aVoice.ExtInitVolR;
            st^.FextToVolR := aVoice.ExtInitVolR;
        end;
    end;
    // Advance glide countdown
    if st^.FextGlide > 0 then
    begin
        if st^.FextGlide >= Cardinal(BB_UPDATE_PERIOD) then
            Dec(st^.FextGlide, BB_UPDATE_PERIOD)
        else
            st^.FextGlide := 0;
    end;
end;

{ One update of a drops or rain voice: played, or read from the scout's tape (TWaterMode). }
procedure TGnauralSynth.waterTick(aV: Integer; aMother: PSmallInt; aLength: Integer; aLowcut: Single);
var
    st: PVoiceSynthState;
begin
    st := @FvoiceStates[aV];
    if FwaterMode = wmReplay then
    begin
        st^.FwaterMixL := FwaterTape[FwaterTapePos];
        st^.FwaterMixR := FwaterTape[FwaterTapePos + 1];
        Inc(FwaterTapePos, 2);
        Exit;
    end;
    waterStep(st^, aMother, aLength, aLowcut);
    if FwaterMode = wmRecord then
    begin
        FwaterTape[FwaterTapePos] := st^.FwaterMixL;
        FwaterTape[FwaterTapePos + 1] := st^.FwaterMixR;
        Inc(FwaterTapePos, 2);
    end;
end;

{*******************************************************************************
* voiceTick — the control update of one voice, every BB_UPDATE_PERIOD frames, before the voice's sample
* of that frame. The first voice with a duration also ends the loop here (NP-D40), so the voices must be
* ticked in ascending order.
*******************************************************************************}
procedure TGnauralSynth.voiceTick(aV: Integer; aVoice: TVoice);
var
    st: PVoiceSynthState;
    entry: PScheduleEntry;
    ce: Integer;
    volL, volR: Double;
    factor, basefreq, beatfreqHalf, newBeatfreq: Double;
begin
    if aVoice.IsExternalStdin then
    begin
        externalTick(aV, aVoice);
        Exit;
    end;
    // NP-D19 (new-project, владелец 2026-09-16): у голоса НЕТ ни одного entry. Читать нечего, владеть
    // временем нечем — голос просто молчит: ни периодического апдейта, ни синтеза, ни вклада в сумму,
    // состояние не трогается. Ровно как у замьюченного.
    if aVoice.isSilent then
        Exit;

    st := @FvoiceStates[aV];
    ce := st^.FcurEntry;

    // Clamp out-of-bounds entry
    if ce >= aVoice.EntryCount then
    begin
        resetAllVoiceEntries;
        ce := 0;
    end;

    if aVoice.isStatic then
        // NP-D19: entries есть, но ни у одного нет длительности (одна точка).
        // Голос ДЕРЖИТ значения первого entry всё расписание: обхода нет, конца
        // нет — entryFactor сам даёт 0, то есть ровный тон. Раньше
        // absoluteEnd = 0 у такого голоса заканчивал расписание на первом же
        // тике и обрезал файл до 16 428 байт (замер NP1.1).
        ce := 0
    else
    begin
        // NP-D40 (владелец 2026-09-24): петля кончается, когда кончился САМЫЙ ДЛИННЫЙ
        // голос с длительностью, а не первый кончившийся. Решение принимается на апдейте
        // первого по порядку голоса hasDuration (см. FfirstTimedVoice): все голоса после
        // него видят уже обнулённый счётчик и начинают петлю вместе. NP-D20: голоса с
        // длительностью одни сюда и попадают; нет ни одного — FfirstTimedVoice = -1,
        // Fcompleted не выставляется никогда, расписание играет до остановки (офлайн-
        // рендеру конец задаёт --fallback-duration через FrenderLimitFrames).
        if (aV = FfirstTimedVoice) and (FcurrentSampleCount > FloopEndFrame) then
        begin
            FcurrentSampleCount := 0;
            resetAllVoiceEntries;
            ce := 0;
            Dec(FcurrentLoop);
            if FcurrentLoop <= 0 then
                Fcompleted := True;
        end;
        ce := entryWalk(aVoice, ce, FcurrentSampleCount);

        // NP-D40: «Короткий замолкает». Голос, прошедший свою последнюю точку, молчит
        // до конца петли: ни апдейта ниже, ни синтеза, ни вклада в сумму — как
        // замьюченный. На следующей петле счётчик снова 0, и он играет с начала.
        st^.Fended := FcurrentSampleCount > voiceEndFrame(aVoice);
    end;

    st^.FcurEntry := ce;

    // Signal processing only for unmuted voices (NP-D40: и не кончившихся)
    if st^.Fmuted or st^.Fended then
        Exit;

    entry := aVoice.entryAt(ce);
    factor := entryFactor(entry, FcurrentSampleCount);

    // Compute current volumes
    volL := entry^.volLstart + entry^.volLspread * factor;
    volR := entry^.volRstart + entry^.volRspread * factor;
    if st^.FoverrideVolL >= 0 then volL := st^.FoverrideVolL;
    if st^.FoverrideVolR >= 0 then volR := st^.FoverrideVolR;
    st^.FcurVolL := volL;
    st^.FcurVolR := volR;

    case aVoice.VoiceType of
        vtBinaural, vtSam:
        begin
            basefreq := entry^.basefreqStart + entry^.basefreqSpread * factor;
            if st^.FoverrideBasefreq >= 0 then basefreq := st^.FoverrideBasefreq;
            st^.FcurBasefreq := basefreq;

            beatfreqHalf := entry^.beatfreqHalfStart + entry^.beatfreqHalfSpread * factor;
            if st^.FoverrideBeatfreq >= 0 then
                beatfreqHalf := st^.FoverrideBeatfreq / 2;
            st^.FcurBeatfreq := beatfreqHalf * 2;

            if aVoice.VoiceType = vtBinaural then
                binauralControl(basefreq, beatfreqHalf, st^.FcurBeatfreqLfactor, st^.FcurBeatfreqRfactor)
            else
                samControl(basefreq, beatfreqHalf * 2, entry^.samDepthStart + entry^.samDepthSpread * factor,
                    st^.FcurBeatfreqLfactor, st^.FcurBeatfreqRfactor, st^.FcurSamPhi);
        end;

        vtNoise:
            noiseVoiceControl(st^.Fnoise,
                entry^.noiseFlowStart + entry^.noiseFlowSpread * factor,
                entry^.noiseFlowRateStart + entry^.noiseFlowRateSpread * factor,
                entry^.noiseWidthStart + entry^.noiseWidthSpread * factor);

        vtPCM:
            if st^.Fpcm.FrameCount > 0 then
            begin
                if FcurrentSampleCount >= entry^.absoluteStart then
                    st^.FpcmPos := FcurrentSampleCount - entry^.absoluteStart
                else
                    st^.FpcmPos := 0;
            end;

        vtIsoPulse, vtIsoPulseAlt:
        begin
            basefreq := entry^.basefreqStart + entry^.basefreqSpread * factor;
            if st^.FoverrideBasefreq >= 0 then basefreq := st^.FoverrideBasefreq;
            newBeatfreq := (entry^.beatfreqHalfStart + entry^.beatfreqHalfSpread * factor) * 2;
            if st^.FoverrideBeatfreq >= 0 then newBeatfreq := st^.FoverrideBeatfreq;
            isoControl(st^, basefreq, newBeatfreq);
        end;

        vtWaterdrops, vtRain:
        begin
            st^.FcurBasefreq := entry^.basefreqStart + entry^.basefreqSpread * factor;
            if st^.FdropCount = 0 then
                waterVoiceInit(st^, entry^.beatfreqHalfStart);
            if aVoice.VoiceType = vtWaterdrops then
                waterTick(aV, getDropMother, BB_DROPLEN, 8.0)
            else
                waterTick(aV, getRainMother, BB_RAINLEN, 0.15);
        end;
    end;
end;

procedure TGnauralSynth.fillBuffer(aOutput: Pointer; aFrameCount: Cardinal);
var
    k, v: Integer;
    pOut: PSmallInt;
    voice: TVoice;
    sumL, sumR: Double;
    outL, outR: SmallInt;
    sampleL, sampleR: Double;
begin
    pOut := PSmallInt(aOutput);

    for k := 0 to Integer(aFrameCount) - 1 do
    begin
        Dec(FupdatePeriod);
        sumL := 0;
        sumR := 0;

        if not Fpaused and not Fcompleted then
        begin
            // Handle seek
            if FseekTarget >= 0 then
            begin
                FcurrentSampleCount := Cardinal(FseekTarget);
                FseekTarget := -1;
                resetAllVoiceEntries;
            end;

            for v := 0 to FvoiceCount - 1 do
            begin
                voice := Fschedule.getVoice(v);

                // ===== PERIODIC UPDATE (every BB_UPDATE_PERIOD samples) =====
                if FupdatePeriod = 0 then
                    voiceTick(v, voice);

                // ===== PER-SAMPLE SYNTHESIS =====
                // NP-D19: молчащий (без entries) голос пропускается так же, как замьюченный. Не
                // «с громкостью 0», а именно пропускается: pink noise черпает из ОБЩЕГО генератора,
                // и холостой draw сдвинул бы поток остальным шумовым голосам.
                // NP-D40: кончившийся голос с длительностью (Fended) — тот же пропуск: pink noise
                // замолкшего голоса не черпает из общего генератора (seedNoiseStateAt это учитывает).
                if (not FvoiceStates[v].Fmuted) and (not voice.isSilent) and
                   (not FvoiceStates[v].Fended) then
                begin
                    // PS1.1: per-sample synthesis extracted to synthVoiceSample (reused by the
                    // future parallel renderer); mono mix + volume + accumulation stay below.
                    if voice.VoiceType = vtPCM then
                        FreadingVoice^ := v;
                    synthVoiceSample(FvoiceStates[v], Frand, voice.VoiceType, sampleL, sampleR);

                    // Mono mixing
                    if voice.Mono then
                    begin
                        sampleL := (sampleL + sampleR) * 0.5;
                        sampleR := sampleL;
                    end;

                    sumL := sumL + sampleL * FvoiceStates[v].FcurVolL;
                    sumR := sumR + sampleR * FvoiceStates[v].FcurVolR;
                end; // if not muted (per-sample)
            end; // for each voice
        end; // if not paused and not completed

        // Write stereo 16-bit output
        outL := SmallInt(Max(-32767, Min(32767, Round(sumL * FmasterVolLeft))));
        outR := SmallInt(Max(-32767, Min(32767, Round(sumR * FmasterVolRight))));

        if not FstereoSwap then
        begin
            pOut^ := outL;
            Inc(pOut);
            pOut^ := outR;
            Inc(pOut);
        end
        else
        begin
            pOut^ := outR;
            Inc(pOut);
            pOut^ := outL;
            Inc(pOut);
        end;

        // Advance sample counter every BB_UPDATE_PERIOD samples.
        // Only while actually playing: the audio callback keeps pulling frames when paused (it
        // just gets silence, since the synthesis block above is skipped), so advancing here made
        // the playback clock run through the pause. Resuming then jumped forward by exactly how
        // long the pause lasted (measured 2026-07-15: paused at 70.025, resumed at 72.343).
        if FupdatePeriod = 0 then
        begin
            FupdatePeriod := BB_UPDATE_PERIOD;
            if not Fpaused and not Fcompleted then
                Inc(FcurrentSampleCount, BB_UPDATE_PERIOD);
        end;
    end; // for each frame
end;

{*******************************************************************************
* Rendering by time (GRS-D4, plan gnaural-render-speed). The timeline is cut into segments of
* SEGMENT_FRAMES. The synth the writer holds becomes the SCOUT: it walks the schedule without sound and, at
* every segment boundary, a worker copies its whole state and synthesizes that segment with fillBuffer —
* the very routine of the sequential render, from the very state, hence the same bits. The calling thread
* writes the segments in order. The rest after the last whole segment, with the completion frame, is played
* by the scout itself (renderToSink), in the sequential render's chunks: their size decides the silence at
* the end of the file (GRS-D8).
*
* The scout is the serial part, so it carries only what cannot be computed from the frame number (GRS-D7):
* phases, pulse counters, the wave and the frame of «Шум», the generator of pink noise with its low-pass,
* and the drops. A PCM voice costs it one entry walk per segment.
*******************************************************************************}

{*******************************************************************************
* scoutVoice — aTicks updates of one voice with its own state (binaural, SAM, «Шум», isochronic), from
* frame aCount of the loop on, sound left out: the same steps in the same order as voiceTick +
* synthVoiceSample.
*******************************************************************************}
procedure TGnauralSynth.scoutVoice(aV: Integer; aCount: Cardinal; aTicks: Integer);
var
    st: PVoiceSynthState;
    voice: TVoice;
    entry: PScheduleEntry;
    voiceType: TVoiceType;
    isStaticVoice, wrap: Boolean;
    endFrame: Cardinal;
    tick, j, ce: Integer;
    posL, posR, facL, facR, factor, basefreq, beatfreqHalf, phi: Double;
begin
    st := @FvoiceStates[aV];
    voice := Fschedule.getVoice(aV);
    voiceType := voice.VoiceType;
    isStaticVoice := voice.isStatic;
    endFrame := voiceEndFrame(voice);
    ce := st^.FcurEntry;
    if isStaticVoice then
        ce := 0;
    posL := st^.FsinPosL;
    posR := st^.FsinPosR;
    for tick := 1 to aTicks do
    begin
        // The loop ends on the update of the first voice with a duration: the voices before it still
        // see the old counter on that update (voiceTick).
        wrap := (FfirstTimedVoice >= 0) and (aCount > FloopEndFrame);
        if wrap and (aV >= FfirstTimedVoice) then
        begin
            aCount := 0;
            ce := 0;
            wrap := False;
        end;
        if isStaticVoice or (aCount <= endFrame) then
        begin
            if not isStaticVoice then
                ce := entryWalk(voice, ce, aCount);
            entry := voice.entryAt(ce);
            factor := entryFactor(entry, aCount);
            if voiceType = vtNoise then
            begin
                noiseVoiceAdvance(st^.Fnoise, entry^.noiseFlowRateStart + entry^.noiseFlowRateSpread * factor);
                Inc(st^.Fnoise.Fframe, BB_UPDATE_PERIOD);
            end
            else
            begin
                basefreq := entry^.basefreqStart + entry^.basefreqSpread * factor;
                beatfreqHalf := entry^.beatfreqHalfStart + entry^.beatfreqHalfSpread * factor;
                if voiceType in [vtIsoPulse, vtIsoPulseAlt] then
                begin
                    isoControl(st^, basefreq, beatfreqHalf * 2);
                    facL := st^.FcurBeatfreqLfactor;
                    for j := 1 to BB_UPDATE_PERIOD do
                    begin
                        posL := phaseStep(posL, facL);
                        isoCountStep(st^.FphaseSampleCount, st^.FphaseSampleCountStart, st^.FphaseFlag,
                            st^.FphaseEnvelope);
                        isoEnvelopeStep(st^.FphaseEnvelope);
                    end;
                    posR := posL;
                end
                else
                begin
                    // The depth of a SAM voice is not carried from frame to frame: phi is a discarded output.
                    if voiceType = vtSam then
                        samControl(basefreq, beatfreqHalf * 2, 0, facL, facR, phi)
                    else
                        binauralControl(basefreq, beatfreqHalf, facL, facR);
                    for j := 1 to BB_UPDATE_PERIOD do
                    begin
                        posL := phaseStep(posL, facL);
                        posR := phaseStep(posR, facR);
                    end;
                end;
            end;
        end;
        if wrap then
            aCount := 0;
        Inc(aCount, BB_UPDATE_PERIOD);
    end;
    st^.FcurEntry := ce;
    st^.FsinPosL := posL;
    st^.FsinPosR := posR;
end;

{*******************************************************************************
* scoutAdvance — the whole synth aFrames (a multiple of BB_UPDATE_PERIOD) further, without sound. Voices
* with their own state go one by one; the voices that share a generator go together, update by update,
* in voice order, because the order decides who gets which number. The completion frame is never inside.
*******************************************************************************}
procedure TGnauralSynth.scoutAdvance(aFrames: Integer);
var
    v, i, j, tick, ticks, sharedCount, waterCount: Integer;
    voice: TVoice;
    st: PVoiceSynthState;
    wrap: Boolean;

    procedure startNextLoop;
    begin
        FcurrentSampleCount := 0;
        Dec(FcurrentLoop);
        resetAllVoiceEntries;
        wrap := False;
    end;

begin
    ticks := aFrames div BB_UPDATE_PERIOD;
    sharedCount := 0;
    waterCount := 0;
    for v := 0 to FvoiceCount - 1 do
    begin
        voice := Fschedule.getVoice(v);
        if FvoiceStates[v].Fmuted or voice.isSilent then
            Continue;
        case voice.VoiceType of
            vtBinaural, vtSam, vtNoise, vtIsoPulse, vtIsoPulseAlt:
                scoutVoice(v, FcurrentSampleCount, ticks);
            vtPinkNoise, vtWaterdrops, vtRain:
            begin
                FsharedVoices[sharedCount] := v;
                Inc(sharedCount);
                if voice.VoiceType <> vtPinkNoise then
                    Inc(waterCount);
            end;
        end;
    end;
    FwaterTapePos := 0;
    if Length(FwaterTape) < ticks * waterCount * 2 then
        SetLength(FwaterTape, ticks * waterCount * 2);

    for tick := 1 to ticks do
    begin
        wrap := (FfirstTimedVoice >= 0) and (FcurrentSampleCount > FloopEndFrame);
        for i := 0 to sharedCount - 1 do
        begin
            v := FsharedVoices[i];
            if wrap and (v >= FfirstTimedVoice) then
                startNextLoop;
            voiceTick(v, Fschedule.getVoice(v));
        end;
        if wrap then
            startNextLoop;
        if sharedCount > waterCount then
            for j := 1 to BB_UPDATE_PERIOD do
                for i := 0 to sharedCount - 1 do
                begin
                    v := FsharedVoices[i];
                    st := @FvoiceStates[v];
                    if st^.Fended or (Fschedule.getVoice(v).VoiceType <> vtPinkNoise) then
                        Continue;
                    bbLoPass(st^.FnoiseL, SarLongInt(bbRand(Frand), 15));
                    bbLoPass(st^.FnoiseR, SarLongInt(bbRand(Frand), 15));
                end;
        Inc(FcurrentSampleCount, BB_UPDATE_PERIOD);
    end;

    // PCM: only the entry of the last update, so that the next walk is short.
    for v := 0 to FvoiceCount - 1 do
    begin
        voice := Fschedule.getVoice(v);
        if (voice.VoiceType <> vtPCM) or not voice.hasDuration then
            Continue;
        FvoiceStates[v].FcurEntry := entryWalk(voice, FvoiceStates[v].FcurEntry,
            FcurrentSampleCount - BB_UPDATE_PERIOD);
    end;
end;

{*******************************************************************************
* CreateSegmentVoice / copyStateFrom — a worker's own synth. It takes the scout's whole state, not a list
* of fields, so a field added to the state is carried by itself. The samples of the PCM voices stay the
* scout's: the copy only reads them, and with no handles in it there is nothing for it to close.
*******************************************************************************}
constructor TGnauralSynth.CreateSegmentVoice(aScout: TGnauralSynth);
begin
    inherited Create;
    FisSegmentVoice := True;
    FwaterMode := wmReplay;
    FreadingVoice := @FreadingNobody;
    Fschedule := aScout.Fschedule;
    FvoiceCount := aScout.FvoiceCount;
    FtotalSamples := aScout.FtotalSamples;
    FmasterVolLeft := aScout.FmasterVolLeft;
    FmasterVolRight := aScout.FmasterVolRight;
    FstereoSwap := aScout.FstereoSwap;
    FloopEndFrame := aScout.FloopEndFrame;
    FfirstTimedVoice := aScout.FfirstTimedVoice;
    FseekTarget := -1;
    SetLength(FvoiceStates, FvoiceCount);
end;

procedure TGnauralSynth.copyStateFrom(aScout: TGnauralSynth);
var
    v: Integer;
begin
    for v := 0 to FvoiceCount - 1 do
    begin
        FvoiceStates[v] := aScout.FvoiceStates[v];
        FvoiceStates[v].Fpcm.View := nil;
        FvoiceStates[v].Fpcm.MapHandle := 0;
        FvoiceStates[v].Fpcm.FileHandle := 0;
        // The drops belong to the scout, which goes on moving them; this synth reads the tape.
        FvoiceStates[v].Fdrops := nil;
    end;
    Frand := aScout.Frand;
    FcurrentSampleCount := aScout.FcurrentSampleCount;
    FcurrentLoop := aScout.FcurrentLoop;
    Fcompleted := aScout.Fcompleted;
    FupdatePeriod := 1;
    FwaterTapePos := 0;
end;

{ «Шум»: the scout moves the voice's frame but not its filters — they are a function of the frame. }
procedure TGnauralSynth.rebuildNoiseFilters;
var
    v: Integer;
begin
    for v := 0 to FvoiceCount - 1 do
        if (Fschedule.getVoice(v).VoiceType = vtNoise) and not FvoiceStates[v].Fmuted then
            noiseVoiceSeek(FvoiceStates[v].Fnoise, FvoiceStates[v].Fnoise.Fframe);
end;

const
    { NV-D12: «Шум» rebuilds its filters on this very grid, so a segment that starts on it needs no warm-up
      of its own. }
    SEGMENT_FRAMES = 65536;

type
    TSegmentRender = class;

    TSegmentWorker = class(TThread)
    private
        Frender     : TSegmentRender;
        Fsynth      : TGnauralSynth;
        Fslot       : Integer;              // its cell in the pulse
    protected
        procedure   Execute; override;
    public
        constructor Create(aRender: TSegmentRender; aSlot: Integer);
        destructor  Destroy; override;
    end;

    TSegmentBuffer = record
        samples     : array of SmallInt;
        ready       : TEvent;               // synthesized: the writer may take it
        vacant      : TEvent;               // written: a worker may take it
    end;

    {***************************************************************************
     * TSegmentRender — frames [aStart, aEnd) of the render, cut on the grid of SEGMENT_FRAMES. Segment i
     * goes through buffer i mod count, so the memory does not depend on the length of the render.
     ***************************************************************************}
    TSegmentRender = class
    private
        Fscout      : TGnauralSynth;
        Fstart      : Int64;
        Fend        : Int64;
        Fcount      : Integer;
        Fnext       : Integer;              // under Flock, like the scout
        Flock       : TCriticalSection;
        Fbuffers    : array of TSegmentBuffer;
        Fworkers    : array of TSegmentWorker;
        Fstopped    : LongInt;
        FerrorLock  : TCriticalSection;
        Ferror      : string;               // the first one wins; set before Fstopped
        function    segmentStart(aIndex: Integer): Int64;
        function    segmentFrames(aIndex: Integer): Integer;
        function    takeSegment(aSynth: TGnauralSynth; out aIndex: Integer): Boolean;
        procedure   stop;
        procedure   fail(const aMessage: string);
    public
        constructor Create(aScout: TGnauralSynth; aThreads: Integer; aStart, aEnd: Int64);
        destructor  Destroy; override;
        procedure   writeTo(aSink: TFrameSink);
    end;

constructor TSegmentWorker.Create(aRender: TSegmentRender; aSlot: Integer);
begin
    Frender := aRender;
    Fslot := aSlot;
    Fsynth := TGnauralSynth.CreateSegmentVoice(aRender.Fscout);
    Fsynth.FreadingVoice := pulseSlotVoice(aSlot);
    inherited Create(False);
end;

destructor TSegmentWorker.Destroy;
begin
    inherited Destroy;                      // waits for Execute
    Fsynth.Free;
end;

procedure TSegmentWorker.Execute;
var
    index: Integer;
    buffer: ^TSegmentBuffer;
begin
    // An exception that left Execute would kill the thread silently and leave the writer waiting.
    try
        while Frender.takeSegment(Fsynth, index) do
        begin
            buffer := @Frender.Fbuffers[index mod Length(Frender.Fbuffers)];
            // SLW-D7: the unit of the pulse; while it lasts, fillBuffer publishes the PCM voice it reads.
            pulseSegmentBegin(Fslot, Frender.segmentStart(index));
            try
                Fsynth.rebuildNoiseFilters;
                Fsynth.fillBuffer(@buffer^.samples[0], Frender.segmentFrames(index));
            finally
                pulseSlotEnd(Fslot);
            end;
            buffer^.ready.SetEvent;
        end;
    except
        on E: Exception do
            Frender.fail(E.ClassName + ': ' + E.Message);
        else
            Frender.fail('unknown exception');
    end;
end;

constructor TSegmentRender.Create(aScout: TGnauralSynth; aThreads: Integer; aStart, aEnd: Int64);
var
    i: Integer;
    names: array of string;
begin
    inherited Create;
    Fscout := aScout;
    Fstart := aStart;
    Fend := aEnd;
    Fcount := Integer((aEnd - 1) div SEGMENT_FRAMES - aStart div SEGMENT_FRAMES) + 1;
    if aThreads > Fcount then
        aThreads := Fcount;
    Flock := TCriticalSection.Create;
    FerrorLock := TCriticalSection.Create;

    // Half as many again as the workers: a worker that is done early finds a free buffer while the writer
    // still waits for a slower one.
    SetLength(Fbuffers, aThreads + (aThreads + 1) div 2);
    for i := 0 to High(Fbuffers) do
    begin
        SetLength(Fbuffers[i].samples, SEGMENT_FRAMES * 2);
        Fbuffers[i].ready := TEvent.Create(nil, False, False, '');
        Fbuffers[i].vacant := TEvent.Create(nil, False, True, '');
    end;

    names := nil;
    SetLength(names, Fscout.FvoiceCount);
    for i := 0 to High(names) do
        names[i] := Fscout.pulseVoiceName(i);
    pulseSetVoiceNames(names);
    pulseSlotsReset(aThreads);

    SetLength(Fworkers, aThreads);
    for i := 0 to High(Fworkers) do
        Fworkers[i] := TSegmentWorker.Create(Self, i);
end;

destructor TSegmentRender.Destroy;
var
    i: Integer;
begin
    stop;
    for i := 0 to High(Fworkers) do
        Fworkers[i].Free;
    pulseSlotsReset(0);
    for i := 0 to High(Fbuffers) do
    begin
        Fbuffers[i].ready.Free;
        Fbuffers[i].vacant.Free;
    end;
    Flock.Free;
    FerrorLock.Free;
    inherited Destroy;
end;

function TSegmentRender.segmentStart(aIndex: Integer): Int64;
begin
    if aIndex = 0 then
        Result := Fstart
    else
        Result := (Fstart div SEGMENT_FRAMES + aIndex) * SEGMENT_FRAMES;
end;

function TSegmentRender.segmentFrames(aIndex: Integer): Integer;
begin
    if aIndex = Fcount - 1 then
        Result := Integer(Fend - segmentStart(aIndex))
    else
        Result := Integer(segmentStart(aIndex + 1) - segmentStart(aIndex));
end;

{ The next segment: its state goes to aSynth, the scout moves on to the segment after it. }
function TSegmentRender.takeSegment(aSynth: TGnauralSynth; out aIndex: Integer): Boolean;
begin
    Result := False;
    Flock.Enter;
    try
        if (Fstopped <> 0) or (Fnext >= Fcount) then
            Exit;
        aIndex := Fnext;
        Inc(Fnext);
        Fbuffers[aIndex mod Length(Fbuffers)].vacant.WaitFor(High(Cardinal));
        if Fstopped <> 0 then
            Exit;
        aSynth.copyStateFrom(Fscout);
        aSynth.swapWaterTape(Fscout);
        try
            Fscout.scoutAdvance(segmentFrames(aIndex));
        finally
            aSynth.swapWaterTape(Fscout);
        end;
        Result := True;
    finally
        Flock.Leave;
    end;
end;

{ Wakes everybody: whoever waits for a buffer sees Fstopped and leaves. }
procedure TSegmentRender.stop;
var
    i: Integer;
begin
    TInterlocked.Exchange(Fstopped, 1);
    for i := 0 to High(Fbuffers) do
    begin
        if Fbuffers[i].ready <> nil then
            Fbuffers[i].ready.SetEvent;
        if Fbuffers[i].vacant <> nil then
            Fbuffers[i].vacant.SetEvent;
    end;
end;

procedure TSegmentRender.fail(const aMessage: string);
begin
    // Not under Flock: a worker that waits for a buffer holds it.
    FerrorLock.Enter;
    try
        if Ferror = '' then
            Ferror := aMessage;
    finally
        FerrorLock.Leave;
    end;
    stop;
end;

procedure TSegmentRender.writeTo(aSink: TFrameSink);
var
    i: Integer;
    buffer: ^TSegmentBuffer;
begin
    for i := 0 to Fcount - 1 do
    begin
        buffer := @Fbuffers[i mod Length(Fbuffers)];
        // While no worker holds a segment (the disk is slower than the synthesis), the pulse names this one.
        pulseWhat('mix block at frame ' + IntToStr(segmentStart(i)));
        buffer^.ready.WaitFor(High(Cardinal));
        if Fstopped <> 0 then
            raise Exception.Create('parallel render failed: ' + Ferror);
        aSink(@buffer^.samples[0], segmentFrames(i));
        pulseAddDone(segmentFrames(i));
        buffer^.vacant.SetEvent;
    end;
end;

{*******************************************************************************
* renderSegments — frames [aStart, aEnd) from the synth's present state, on aThreads threads. Afterwards the
* synth stands at aEnd as if fillBuffer had played them.
*******************************************************************************}
procedure TGnauralSynth.renderSegments(aSink: TFrameSink; aThreads: Integer; aStart, aEnd: Int64);
var
    render: TSegmentRender;
begin
    FwaterMode := wmRecord;
    try
        render := TSegmentRender.Create(Self, aThreads, aStart, aEnd);
        try
            render.writeTo(aSink);
        finally
            render.Free;
        end;
    finally
        FwaterMode := wmPlay;
    end;
    rebuildNoiseFilters;
    FupdatePeriod := 1;
end;

{*******************************************************************************
* renderToSink — a whole render to a file: whole segments on aThreads threads, then the rest with the
* completion frame here. One thread, a schedule of less than two segments, a voice driven from stdin —
* everything here, the plain sequential render.
*******************************************************************************}
procedure TGnauralSynth.renderToSink(aSink: TFrameSink; aThreads: Integer);
const
    { The size of the sequential chunk decides the silence after the completion frame: the last chunk is
      written whole. }
    CHUNK_FRAMES = 4096;
var
    samples: array of SmallInt;
    written: Int64;
    take: Integer;
begin
    pulseSetTotal(plannedRenderFrames);
    written := segmentedFrames(aThreads);
    if written > 0 then
    begin
        renderSegments(aSink, aThreads, 0, written);
        pulseWhat('tail (sequential)');
    end
    else
        pulseWhat('all voices (sequential)');

    samples := nil;
    SetLength(samples, CHUNK_FRAMES * 2);
    while True do
    begin
        take := CHUNK_FRAMES;
        // NP-D20: у расписания без длительности своего конца нет, isCompleted не наступит никогда. Длину
        // задаёт --fallback-duration, и пишется РОВНО она: последний кусок урезан по остатку.
        if FrenderLimitFrames > 0 then
        begin
            if FrenderLimitFrames - written < take then
                take := Integer(FrenderLimitFrames - written);
            if take = 0 then
                Break;
        end
        else if Fcompleted then
            Break;
        fillBuffer(@samples[0], Cardinal(take));
        aSink(@samples[0], take);
        Inc(written, take);
        pulseAddDone(take);
        pulseTick;
    end;
end;

{ How many frames from the start go by segments: whole ones, all before the completion frame. }
function TGnauralSynth.segmentedFrames(aThreads: Integer): Int64;
var
    v: Integer;
begin
    Result := 0;
    if aThreads <= 1 then
        Exit;
    for v := 0 to FvoiceCount - 1 do
        if Fschedule.getVoice(v).IsExternalStdin then
            Exit;
    if FfirstTimedVoice >= 0 then
        Result := finishFrame;
    if (FrenderLimitFrames > 0) and ((Result = 0) or (FrenderLimitFrames < Result)) then
        Result := FrenderLimitFrames;
    Result := Result div SEGMENT_FRAMES * SEGMENT_FRAMES;
    if Result < 2 * SEGMENT_FRAMES then
        Result := 0;
end;

procedure TGnauralSynth.swapWaterTape(aOther: TGnauralSynth);
var
    tape: TWaterTape;
begin
    tape := FwaterTape;
    FwaterTape := aOther.FwaterTape;
    aOther.FwaterTape := tape;
end;

{ The frame on which the last loop ends (fillBuffer completes after one loop when LoopCount <= 0): a loop
  wraps on the first update past its end. Only for a schedule with a duration. }
function TGnauralSynth.finishFrame: Int64;
begin
    Result := Fschedule.LoopCount;
    if Result < 1 then
        Result := 1;
    Result := Result * ((Int64(FloopEndFrame) div BB_UPDATE_PERIOD + 1) * BB_UPDATE_PERIOD);
end;

{*******************************************************************************
* canRenderParallel (PS2.1 / PS-D8) — offline parallel path is usable only when the schedule is
* single-loop AND every voice is binaural, PCM, SAM or «Шум» (their periodic-update is decoupled from per-sample
* state). iso/pink/water/external stay on the sequential fillBuffer (fallback).
*******************************************************************************}
function TGnauralSynth.canRenderParallel: Boolean;
var
    v: Integer;
    vt: TVoiceType;
begin
    Result := False;
    if Fschedule = nil then Exit;
    if Fschedule.LoopCount <> 1 then Exit;
    for v := 0 to FvoiceCount - 1 do
    begin
        if Fschedule.getVoice(v).IsExternalStdin then Exit;
        vt := Fschedule.getVoice(v).VoiceType;
        if not (vt in [vtBinaural, vtPCM, vtSam, vtNoise]) then Exit;
    end;
    Result := True;
end;

{*******************************************************************************
* PS2.1 Stage B — worker pool for the offline voice-parallel renderer.
*
* Shared context lives on the renderOfflineData stack; workers hold a pointer for the render's
* duration. Two barrier phases per block:
*   ppSynthVoices — workers + coordinator CLAIM live voices (work-stealing over ctx.live via
*     TInterlocked.Increment) and, per claimed voice, first build its control row (the per-voice
*     periodic-update: entry-walk carries FcurEntry, vol/freq interpolation at each 16-frame tick —
*     per-voice-independent, so it parallelizes with the synth), then run the per-sample synth into
*     the voice's PRIVATE accL/accR row. No cross-voice state: these voices touch only their own
*     TVoiceSynthState (the canRenderParallel gate excludes noise/water/iso/external).
*   ppSumFrames — static frame slices; each slice sums its frames over live voices in ASCENDING
*     voice order (float addition is not associative — this preserves fillBuffer's exact sum order),
*     applies master gain + clamp and writes the interleaved output. Frames are independent here,
*     so slicing by frame is bit-safe.
* Muted voices are excluded up front (ctx.live), matching fillBuffer exactly: no synthesis, no
* state advance, no sum contribution. Events give the necessary memory ordering (full fences).
*******************************************************************************}
type
    TVoiceCtrl = record
        LfacL, LfacR, volL, volR: Double;
        samPhi: Double;         // sam-voice: vtSam only
        noiseFlow, noiseRate, noiseWidth: Double;   // noise-voice: vtNoise only
        pcmPos: Cardinal;
        // NP-D40: голос с длительностью уже прошёл свою последнюю точку — на этом тике он молчит,
        // как в fillBuffer (Fended): синтеза нет, состояние заморожено, вклад в сумму ноль.
        ended: Boolean;
    end;

    TParPhase = (ppSynthVoices, ppSumFrames);

    TParRenderCtx = record
        synth       : TGnauralSynth;
        live        : array of Integer;               // unmuted voice indices, ascending
        ctrl        : array of array of TVoiceCtrl;   // [voice][tick] control snapshots
        accL, accR  : array of array of Double;       // [voice][frame] per-voice contributions
        outBuf      : array of SmallInt;              // interleaved L/R output of the block
        blockStart  : Int64;                          // absolute frame index of the block start
        frames      : Integer;                        // frames in the current block
        ticks       : Integer;                        // frames div BB_UPDATE_PERIOD
        phase       : TParPhase;
        nextLive    : LongInt;                        // ppSynthVoices: shared claim counter
        sliceCount  : Integer;                        // ppSumFrames: slice count (= thread count)
        errorFlag   : LongInt;                        // 0 = ok; first worker error wins
        errorMsg    : string;
    end;
    PParRenderCtx = ^TParRenderCtx;

    TRenderWorker = class(TThread)
    private
        Fctx        : PParRenderCtx;
        FsliceIndex : Integer;
        FwakeEvent  : TEvent;
        FdoneEvent  : TEvent;
        Fquit       : Boolean;
    protected
        procedure   Execute; override;
    public
        constructor CreateWorker(aCtx: PParRenderCtx; aSliceIndex: Integer);
        destructor  Destroy; override;
        procedure   kick;
        procedure   waitDone;
        procedure   shutdown;
    end;

{*******************************************************************************
* parRenderVoice — one voice's whole block: control row (periodic-update), then per-sample synth
* into the voice's private accumulator row. Same expressions as the sequential fillBuffer path.
*******************************************************************************}
procedure parRenderVoice(aCtx: PParRenderCtx; aV: Integer);
var
    s: TGnauralSynth;
    voice: TVoice;
    entry: TScheduleEntry;
    ce, tick, k, i: Integer;
    csc: Cardinal;
    isStaticVoice, ended: Boolean;
    factor, bfreq, bhalf: Double;
    sL, sR: Double;
begin
    s := aCtx^.synth;
    voice := s.Fschedule.getVoice(aV);

    // Control row: the per-voice periodic-update at each 16-frame tick. The entry walk carries
    // FcurEntry across blocks; the bulk has no wrap by construction (all frames pre-completion).
    // NP-D19: голос без длительности держит entry 0 всё расписание — обхода entries у него нет,
    // ровно как в fillBuffer (иначе при двух entry с duration="0" контрольная строка ушла бы на
    // entry 1 и параллельный рендер разошёлся бы с последовательным). Голос БЕЗ entries сюда не
    // доходит вовсе: renderOfflineWindow не берёт его в ctx.live.
    isStaticVoice := voice.isStatic;
    ce := s.FvoiceStates[aV].FcurEntry;
    if isStaticVoice then
        ce := 0;
    ended := False;
    for tick := 0 to aCtx^.ticks - 1 do
    begin
        csc := Cardinal(aCtx^.blockStart + Int64(tick) * BB_UPDATE_PERIOD);
        if not isStaticVoice then
        begin
            while (ce > 0) and (csc < voice.getEntry(ce).absoluteStart) do Dec(ce);
            while (ce < voice.EntryCount - 1) and (csc > voice.getEntry(ce).absoluteEnd) do Inc(ce);
            // NP-D40: то же условие, что Fended в fillBuffer. Перехода петли в балке нет (все его
            // кадры строго до завершения), так что кончившийся голос здесь уже не оживает.
            ended := csc > voiceEndFrame(voice);
        end;
        aCtx^.ctrl[aV][tick].ended := ended;
        if ended then
            Continue;
        entry := voice.getEntry(ce);
        if entry.duration > 0 then
            factor := (csc - entry.absoluteStart) / (entry.duration * BB_AUDIOSAMPLERATE)
        else
            factor := 0;
        aCtx^.ctrl[aV][tick].volL := entry.volLstart + entry.volLspread * factor;
        aCtx^.ctrl[aV][tick].volR := entry.volRstart + entry.volRspread * factor;
        if voice.VoiceType = vtBinaural then
        begin
            bfreq := entry.basefreqStart + entry.basefreqSpread * factor;
            bhalf := entry.beatfreqHalfStart + entry.beatfreqHalfSpread * factor;
            aCtx^.ctrl[aV][tick].LfacL := (bfreq + bhalf) * BB_SAMPLE_FACTOR;
            aCtx^.ctrl[aV][tick].LfacR := (bfreq - bhalf) * BB_SAMPLE_FACTOR;
        end
        else if voice.VoiceType = vtSam then
        begin
            bfreq := entry.basefreqStart + entry.basefreqSpread * factor;
            bhalf := entry.beatfreqHalfStart + entry.beatfreqHalfSpread * factor;
            samControl(bfreq, bhalf * 2, entry.samDepthStart + entry.samDepthSpread * factor,
                aCtx^.ctrl[aV][tick].LfacL, aCtx^.ctrl[aV][tick].LfacR, aCtx^.ctrl[aV][tick].samPhi);
        end
        else if voice.VoiceType = vtNoise then
        begin
            aCtx^.ctrl[aV][tick].noiseFlow := entry.noiseFlowStart + entry.noiseFlowSpread * factor;
            aCtx^.ctrl[aV][tick].noiseRate := entry.noiseFlowRateStart + entry.noiseFlowRateSpread * factor;
            aCtx^.ctrl[aV][tick].noiseWidth := entry.noiseWidthStart + entry.noiseWidthSpread * factor;
        end
        else // vtPCM
        begin
            if s.FvoiceStates[aV].Fpcm.FrameCount > 0 then
            begin
                if csc >= entry.absoluteStart then
                    aCtx^.ctrl[aV][tick].pcmPos := csc - entry.absoluteStart
                else
                    aCtx^.ctrl[aV][tick].pcmPos := 0;
            end;
        end;
    end;
    s.FvoiceStates[aV].FcurEntry := ce;
    s.FvoiceStates[aV].Fended := ended;

    // Per-sample synth into the private accumulator row.
    for k := 0 to aCtx^.frames - 1 do
    begin
        i := k div BB_UPDATE_PERIOD;
        // NP-D40: молчащий голос не синтезируется (фаза и позиция PCM заморожены, как в fillBuffer)
        // и кладёт в сумму +0.0. Прибавление +0.0 не меняет ни одного конечного числа, а -0.0
        // превращает в +0.0 — Round от обоих ноль, так что кадр вывода тот же, что у fillBuffer,
        // где этого слагаемого нет вовсе.
        if aCtx^.ctrl[aV][i].ended then
        begin
            aCtx^.accL[aV][k] := 0;
            aCtx^.accR[aV][k] := 0;
            Continue;
        end;
        if (k mod BB_UPDATE_PERIOD) = 0 then
        begin
            s.FvoiceStates[aV].FcurBeatfreqLfactor := aCtx^.ctrl[aV][i].LfacL;
            s.FvoiceStates[aV].FcurBeatfreqRfactor := aCtx^.ctrl[aV][i].LfacR;
            if voice.VoiceType = vtPCM then
                s.FvoiceStates[aV].FpcmPos := aCtx^.ctrl[aV][i].pcmPos
            else if voice.VoiceType = vtSam then
                s.FvoiceStates[aV].FcurSamPhi := aCtx^.ctrl[aV][i].samPhi
            else if voice.VoiceType = vtNoise then
                noiseVoiceControl(s.FvoiceStates[aV].Fnoise, aCtx^.ctrl[aV][i].noiseFlow,
                    aCtx^.ctrl[aV][i].noiseRate, aCtx^.ctrl[aV][i].noiseWidth);
        end;
        synthVoiceSample(s.FvoiceStates[aV], s.Frand, voice.VoiceType, sL, sR);
        if voice.Mono then
        begin
            sL := (sL + sR) * 0.5;
            sR := sL;
        end;
        aCtx^.accL[aV][k] := sL * aCtx^.ctrl[aV][i].volL;
        aCtx^.accR[aV][k] := sR * aCtx^.ctrl[aV][i].volR;
    end;
end;

{*******************************************************************************
* parClaimVoices — work-stealing loop over the live voices (dynamic balance: one expensive
* binaural voice does not serialize the cheap PCM ones behind it).
*******************************************************************************}
procedure parClaimVoices(aCtx: PParRenderCtx; aSlot: Integer);
var
    idx: LongInt;
begin
    repeat
        idx := TInterlocked.Increment(aCtx^.nextLive) - 1;
        if idx > High(aCtx^.live) then Break;
        // SLW-D7: this worker's unit (voice x block) and when it took it — the pulse names the voice
        // of the oldest unfinished one; a finished unit is the pulse's serial.
        pulseSlotBegin(aSlot, aCtx^.live[idx]);
        try
            parRenderVoice(aCtx, aCtx^.live[idx]);
        finally
            pulseSlotEnd(aSlot);
        end;
    until False;
end;

{*******************************************************************************
* parSumFrameSlice — sum this slice's frames over live voices in ascending voice order (the
* sequential sum order), apply master gain + clamp and write the interleaved output.
*******************************************************************************}
procedure parSumFrameSlice(aCtx: PParRenderCtx; aSliceIndex: Integer);
var
    s: TGnauralSynth;
    k, k0, k1, li, v: Integer;
    sumL, sumR: Double;
    outL, outR: SmallInt;
begin
    s := aCtx^.synth;
    k0 := (aCtx^.frames * aSliceIndex) div aCtx^.sliceCount;
    k1 := (aCtx^.frames * (aSliceIndex + 1)) div aCtx^.sliceCount;
    for k := k0 to k1 - 1 do
    begin
        sumL := 0;
        sumR := 0;
        for li := 0 to High(aCtx^.live) do
        begin
            v := aCtx^.live[li];
            sumL := sumL + aCtx^.accL[v][k];
            sumR := sumR + aCtx^.accR[v][k];
        end;
        outL := SmallInt(Max(-32767, Min(32767, Round(sumL * s.FmasterVolLeft))));
        outR := SmallInt(Max(-32767, Min(32767, Round(sumR * s.FmasterVolRight))));
        if not s.FstereoSwap then
        begin
            aCtx^.outBuf[k * 2]     := outL;
            aCtx^.outBuf[k * 2 + 1] := outR;
        end
        else
        begin
            aCtx^.outBuf[k * 2]     := outR;
            aCtx^.outBuf[k * 2 + 1] := outL;
        end;
    end;
end;

{ TRenderWorker }

constructor TRenderWorker.CreateWorker(aCtx: PParRenderCtx; aSliceIndex: Integer);
begin
    Fctx := aCtx;
    FsliceIndex := aSliceIndex;
    Fquit := False;
    // Events BEFORE the thread starts (Execute blocks on FwakeEvent immediately).
    FwakeEvent := TEvent.Create(nil, False, False, '');
    FdoneEvent := TEvent.Create(nil, False, False, '');
    inherited Create(False);
end;

destructor TRenderWorker.Destroy;
begin
    inherited Destroy;   // thread already exited via shutdown -> no self-wait
    FwakeEvent.Free;
    FdoneEvent.Free;
end;

procedure TRenderWorker.Execute;
begin
    while True do
    begin
        FwakeEvent.WaitFor(High(Cardinal));
        if Fquit then
            Break;
        // An exception escaping Execute would kill the thread silently and hang the
        // coordinator's waitDone — catch, record (first error wins), and ALWAYS signal done.
        try
            case Fctx^.phase of
                ppSynthVoices: parClaimVoices(Fctx, FsliceIndex);
                ppSumFrames:   parSumFrameSlice(Fctx, FsliceIndex);
            end;
        except
            on E: Exception do
                if TInterlocked.CompareExchange(Fctx^.errorFlag, 1, 0) = 0 then
                    Fctx^.errorMsg := E.ClassName + ': ' + E.Message;
        end;
        FdoneEvent.SetEvent;
    end;
end;

procedure TRenderWorker.kick;
begin
    FwakeEvent.SetEvent;
end;

procedure TRenderWorker.waitDone;
begin
    FdoneEvent.WaitFor(High(Cardinal));
end;

procedure TRenderWorker.shutdown;
begin
    Fquit := True;
    FwakeEvent.SetEvent;   // banked if the worker is mid-phase (auto-reset stays signaled)
    WaitFor;
end;

{*******************************************************************************
* renderOfflineRange (IR2.1) — the ranged entry point; see the interface comment.
*******************************************************************************}
{*******************************************************************************
* IR9.2 — which schedules can be rendered BY RANGE. Deliberately a different question from
* canRenderParallel, which asks whether voices can be synthesized CONCURRENTLY.
*
* Pink noise fails the parallel test for a reason that has nothing to do with seeking: the voices
* share one global generator, so running them in threads would make the draw order — and therefore
* the output — depend on scheduling. It passes the ranged test, because a ranged render can walk the
* voices in the same order the sequential renderer does, and IR9.1/IR9.2 can put the generator and
* the filters exactly where that walk expects them.
*
* Still refused: water/rain (draws depend on the data, so the position in the stream is not a
* closed form), isochronic (a pulse counter, a half-period flag and an envelope, all driven by a
* period that changes with beatfreq), and external stdin.
*******************************************************************************}
function TGnauralSynth.canRenderRange: Boolean;
var
    v: Integer;
    vt: TVoiceType;
begin
    Result := False;
    if Fschedule = nil then Exit;
    if Fschedule.LoopCount <> 1 then Exit;
    for v := 0 to FvoiceCount - 1 do
    begin
        if Fschedule.getVoice(v).IsExternalStdin then Exit;
        vt := Fschedule.getVoice(v).VoiceType;
        if not (vt in [vtBinaural, vtPCM, vtPinkNoise, vtSam, vtNoise]) then Exit;
    end;
    Result := True;
end;

function TGnauralSynth.renderOfflineRange(aStream: TStream; aThreads: Integer;
    aStartFrame, aEndFrame: Int64;
    out aFirstFrame, aFrameCount: Int64): Boolean;
begin
    { The voice-parallel path stays the preferred one — it is what makes a full render fast — but it
      cannot carry pink noise (see canRenderRange). Such schedules take the sequential window. }
    if canRenderParallel then
        Result := renderOfflineWindow(aStream, aThreads, aStartFrame, aEndFrame,
            aFirstFrame, aFrameCount)
    else
        Result := renderSequentialWindow(aStream, aStartFrame, aEndFrame,
            aFirstFrame, aFrameCount);
end;

{*******************************************************************************
* IR9.2 — the ranged render for schedules the parallel path cannot take (today: pink noise).
*
* Byte-identity is against the SEQUENTIAL full render, because that is what those schedules produce:
* the writer falls back to fillBuffer when canRenderParallel is false. So this seeds the state at the
* window start and then runs fillBuffer itself — the same routine, over the same frames, in the same
* order. Nothing about how a frame is computed changes; only where the loop begins.
*
* The window snaps outward to the update-tick grid for the same reason the parallel one does: control
* values are recomputed once per tick and then held.
*******************************************************************************}
function TGnauralSynth.renderSequentialWindow(aStream: TStream;
    aStartFrame, aEndFrame: Int64;
    out aFirstFrame, aFrameCount: Int64): Boolean;
const
    CHUNK = 4096;
var
    buf: array of SmallInt;
    winStart, winEnd, pos: Int64;
    take: Integer;
begin
    Result := False;
    aFirstFrame := 0;
    aFrameCount := 0;
    if not canRenderRange then Exit;

    winStart := aStartFrame;
    if winStart < 0 then winStart := 0;
    winStart := (winStart div BB_UPDATE_PERIOD) * BB_UPDATE_PERIOD;

    if aEndFrame < 0 then
        winEnd := FtotalSamples
    else
    begin
        winEnd := ((aEndFrame + BB_UPDATE_PERIOD - 1) div BB_UPDATE_PERIOD) * BB_UPDATE_PERIOD;
        if winEnd > FtotalSamples then winEnd := FtotalSamples;
    end;
    if winEnd <= winStart then Exit;
    pulseSetTotal(winEnd - winStart);

    { A render to a file starts the stream from its seeds; so does this window, independently of
      anything drawn earlier in the process. }
    bbSeedRand(Frand, BB_RAND_SEED_1, BB_RAND_SEED_2);
    resetAllVoiceEntries;
    seedVoicePhasesAt(winStart);
    seedNoiseStateAt(winStart);
    FcurrentSampleCount := Cardinal(winStart);
    { fillBuffer decrements this BEFORE testing it for zero, so 1 — the constructor's value — is what
      makes the window's first sample open a control tick, exactly as frame 0 does in a full render.
      Setting it to 0 instead underflows the counter and the tick never fires. }
    FupdatePeriod := 1;

    // SLW-D7: the window is all this writes; every chunk is a unit of work of the pulse.
    pulseWhat('all voices (sequential)');
    SetLength(buf, CHUNK * 2);
    pos := winStart;
    while pos < winEnd do
    begin
        take := CHUNK;
        if pos + take > winEnd then
            take := Integer(winEnd - pos);
        fillBuffer(@buf[0], take);
        aStream.WriteBuffer(buf[0], take * 2 * SizeOf(SmallInt));
        Inc(pos, take);
        pulseAddDone(take);
        pulseTick;
    end;

    aFirstFrame := winStart;
    aFrameCount := winEnd - winStart;
    Result := True;
end;

{*******************************************************************************
* renderOfflineWindow (PS2.1, windowed by IR2.1) — render frames [aStartFrame, aEndFrame) of the
* 16-bit stereo stream. aStartFrame = 0 and aEndFrame < 0 is the whole render, which MUST stay byte-identical: the window bounds only decide where the block loop starts and
* stops, never how a frame is computed.
*******************************************************************************}
function TGnauralSynth.renderOfflineWindow(aStream: TStream; aThreads: Integer;
    aStartFrame, aEndFrame: Int64;
    out aFirstFrame, aFrameCount: Int64): Boolean;
const
    // Big blocks amortize the two pool barriers per block. The TAIL still writes the sequential
    // renderer's 4096-frame chunks: the final chunk is zero-padded past completion, so the chunk
    // size determines the file's trailing silence — it must match to stay byte-identical.
    BLK        = 65536;
    TICKS      = BLK div BB_UPDATE_PERIOD;   // 4096
    TAIL_CHUNK = 4096;
var
    ctx: TParRenderCtx;
    workers: array of TRenderWorker;
    tailBuf: array of SmallInt;
    needTail: Boolean;
    v, w, chunk, bulkBlocks: Integer;
    Emax, completionFrame, bulkFrames: Int64;
    pos, winStart, winEnd, bulkEnd: Int64;
    names: array of string;
begin
    Result := False;
    aFirstFrame := 0;
    aFrameCount := 0;
    if not canRenderParallel then Exit;
    if aThreads <= 1 then Exit;

    // Single-loop completion tick: first update tick where currentSampleCount > the loop end.
    // NP-D40: конец петли — самый длинный голос с длительностью (FloopEndFrame, тот же, по которому
    // завершает fillBuffer); до NP-D40 здесь был минимум — тогда расписание кончалось по самому
    // короткому голосу. Голоса короче молчат с середины балка — это делает parRenderVoice (ended).
    // NP-D19/NP-D20: считают его ТОЛЬКО голоса с длительностью. Если таких голосов нет вовсе, конца
    // у расписания нет: параллельный путь честно отказывается (Exit False), и писатель уходит на
    // последовательный, где длину задаёт бюджет --fallback-duration.
    if FfirstTimedVoice < 0 then Exit;
    Emax := FloopEndFrame;
    completionFrame := ((Emax div BB_UPDATE_PERIOD) + 1) * BB_UPDATE_PERIOD;
    bulkBlocks := (completionFrame div BLK) - 1;   // conservative: a full block before completion
    if bulkBlocks < 1 then Exit;                   // too short to bother -> caller renders sequentially
    bulkFrames := Int64(bulkBlocks) * BLK;

    // IR2.1 window. The start snaps DOWN to the 16-frame update-tick grid so the ranged render lands
    // on the same absolute ticks a full render uses (parRenderVoice derives every control value from
    // the absolute frame index, so block ALIGNMENT is free — only the tick grid must match). The end
    // snaps UP for the same reason. A window that reaches past bulkFrames must go through the
    // completion/wrap TAIL, and the tail's 4096-frame chunking is only byte-identical when it starts
    // where the full render starts it — so such a window is extended to the end of the render, and a
    // start beyond bulkFrames is pulled back to it. The caller is told what it actually got.
    winStart := aStartFrame;
    if winStart < 0 then
        winStart := 0;
    winStart := (winStart div BB_UPDATE_PERIOD) * BB_UPDATE_PERIOD;
    if winStart > bulkFrames then
        winStart := bulkFrames;
    if aEndFrame < 0 then
        winEnd := -1
    else
    begin
        winEnd := ((aEndFrame + BB_UPDATE_PERIOD - 1) div BB_UPDATE_PERIOD) * BB_UPDATE_PERIOD;
        if winEnd <= winStart then
            winEnd := winStart + BB_UPDATE_PERIOD;
    end;
    needTail := (winEnd < 0) or (winEnd > bulkFrames);
    if needTail then
        bulkEnd := bulkFrames
    else
        bulkEnd := winEnd;
    aFirstFrame := winStart;
    // SLW-D7: what this window writes. The tail starts at bulkFrames (a multiple of its 4096-frame
    // chunk) and runs whole to the completion, so a window that reaches it ends where a whole render
    // ends: plannedRenderFrames.
    if needTail then
        pulseSetTotal(plannedRenderFrames - winStart)
    else
        pulseSetTotal(bulkEnd - winStart);

    // Live voices (unmuted), ascending. fillBuffer neither synthesizes nor sums muted voices and
    // their state stays frozen — excluding them here reproduces that exactly. In offline -o mode
    // mutes only come from the schedule XML, fixed for the whole render.
    // NP-D19: голос без entries исключается здесь по той же причине, по которой исключён
    // замьюченный — fillBuffer его не синтезирует и в сумму не кладёт. Это не оптимизация: без
    // исключения parRenderVoice позвал бы getEntry(0) и уронил бы рендер.
    ctx.synth := Self;
    SetLength(ctx.live, 0);
    for v := 0 to FvoiceCount - 1 do
        if (not FvoiceStates[v].Fmuted) and (not Fschedule.getVoice(v).isSilent) then
        begin
            SetLength(ctx.live, Length(ctx.live) + 1);
            ctx.live[High(ctx.live)] := v;
        end;
    SetLength(ctx.ctrl, FvoiceCount, TICKS);
    SetLength(ctx.accL, FvoiceCount, BLK);
    SetLength(ctx.accR, FvoiceCount, BLK);
    SetLength(ctx.outBuf, BLK * 2);
    ctx.frames := BLK;
    ctx.ticks := TICKS;
    ctx.sliceCount := aThreads;
    ctx.errorFlag := 0;
    ctx.errorMsg := '';
    Result := True;

    // IR2.1: bring the voice states to where a full render would have left them at winStart. A
    // no-op for the full render (winStart = 0).
    seedVoicePhasesAt(winStart);

    // SLW-D7: the pulse names a busy worker's voice; one slot per worker, the coordinator's is 0.
    names := nil;
    SetLength(names, FvoiceCount);
    for v := 0 to FvoiceCount - 1 do
        names[v] := pulseVoiceName(v);
    pulseSetVoiceNames(names);
    pulseSlotsReset(aThreads);

    SetLength(workers, aThreads - 1);
    for w := 0 to High(workers) do
        workers[w] := nil;
    try
        for w := 0 to High(workers) do
            workers[w] := TRenderWorker.CreateWorker(@ctx, w + 1);   // coordinator = slice 0

        pos := winStart;
        while pos < bulkEnd do
        begin
            // Full render: bulkEnd - winStart is a whole number of BLK blocks, so this is the old
            // `for bi := 0 to bulkBlocks - 1` loop. A ranged window can end on a short final block;
            // it is still a whole number of 16-frame ticks, which is all parRenderVoice requires.
            chunk := BLK;
            if bulkEnd - pos < chunk then
                chunk := Integer(bulkEnd - pos);
            ctx.blockStart := pos;
            ctx.frames := chunk;
            ctx.ticks := chunk div BB_UPDATE_PERIOD;
            // Between the phases no worker holds a voice: the pulse then names the block.
            pulseWhat('mix block at frame ' + IntToStr(pos));
            // Phase 1: per-voice control row + per-sample synth (work-stealing).
            ctx.phase := ppSynthVoices;
            ctx.nextLive := 0;
            for w := 0 to High(workers) do workers[w].kick;
            parClaimVoices(@ctx, 0);
            for w := 0 to High(workers) do workers[w].waitDone;
            if ctx.errorFlag <> 0 then
                raise Exception.Create('parallel render failed: ' + ctx.errorMsg);
            // Phase 2: fixed-order per-frame sum + clamp, static frame slices.
            ctx.phase := ppSumFrames;
            for w := 0 to High(workers) do workers[w].kick;
            parSumFrameSlice(@ctx, 0);
            for w := 0 to High(workers) do workers[w].waitDone;
            if ctx.errorFlag <> 0 then
                raise Exception.Create('parallel render failed: ' + ctx.errorMsg);
            aStream.WriteBuffer(ctx.outBuf[0], chunk * 2 * SizeOf(SmallInt));
            Inc(aFrameCount, chunk);
            Inc(pos, chunk);
            pulseAddDone(chunk);
        end;
    finally
        for w := 0 to High(workers) do
            if workers[w] <> nil then
            begin
                workers[w].shutdown;
                workers[w].Free;
            end;
        pulseSlotsReset(0);
    end;

    // Handoff: shared timeline state = bulk end; completion/wrap TAIL via the unchanged fillBuffer
    // in the sequential renderer's chunk size (see const note). A ranged window that stops before
    // the tail skips this entirely; one that reaches it renders the tail whole (its chunking is only
    // byte-identical from bulkFrames on).
    if not needTail then
        Exit;
    FcurrentSampleCount := Cardinal(bulkFrames);
    FupdatePeriod := 1;
    pulseWhat('tail (sequential)');
    SetLength(tailBuf, TAIL_CHUNK * 2);
    while not Fcompleted do
    begin
        fillBuffer(@tailBuf[0], TAIL_CHUNK);
        aStream.WriteBuffer(tailBuf[0], TAIL_CHUNK * 2 * SizeOf(SmallInt));
        Inc(aFrameCount, TAIL_CHUNK);
        pulseAddDone(TAIL_CHUNK);
        pulseTick;
    end;
end;

{ Real-time control methods }

procedure TGnauralSynth.pause;
begin
    Fpaused := True;
end;

procedure TGnauralSynth.resume;
begin
    Fpaused := False;
end;

function TGnauralSynth.isPaused: Boolean;
begin
    Result := Fpaused;
end;

procedure TGnauralSynth.seek(aTimeSeconds: Double);
begin
    FseekTarget := Round(aTimeSeconds * BB_AUDIOSAMPLERATE);
end;

procedure TGnauralSynth.setMasterVolume(aVolLeft, aVolRight: Double);
begin
    FmasterVolLeft := aVolLeft;
    FmasterVolRight := aVolRight;
end;

procedure TGnauralSynth.muteVoice(aVoiceIndex: Integer; aMuted: Boolean);
begin
    if (aVoiceIndex >= 0) and (aVoiceIndex < FvoiceCount) then
        FvoiceStates[aVoiceIndex].Fmuted := LongBool(aMuted);
end;

procedure TGnauralSynth.setVoiceBeatFreq(aVoiceIndex: Integer; aBeatFreq: Double);
begin
    if (aVoiceIndex >= 0) and (aVoiceIndex < FvoiceCount) then
        FvoiceStates[aVoiceIndex].FoverrideBeatfreq := aBeatFreq;
end;

procedure TGnauralSynth.setVoiceBaseFreq(aVoiceIndex: Integer; aBaseFreq: Double);
begin
    if (aVoiceIndex >= 0) and (aVoiceIndex < FvoiceCount) then
        FvoiceStates[aVoiceIndex].FoverrideBasefreq := aBaseFreq;
end;

procedure TGnauralSynth.setVoiceVolume(aVoiceIndex: Integer; aVolL, aVolR: Double);
begin
    if (aVoiceIndex >= 0) and (aVoiceIndex < FvoiceCount) then
    begin
        FvoiceStates[aVoiceIndex].FoverrideVolL := aVolL;
        FvoiceStates[aVoiceIndex].FoverrideVolR := aVolR;
    end;
end;

function TGnauralSynth.getCurrentLoop: Integer;
begin
    // FcurrentLoop counts DOWN from the schedule's LoopCount to 0 (0 => completed). Report the
    // 1-based loop number counting UP (loop 1 = first pass). Clamped for the momentary boundary tick.
    if Fschedule = nil then
        Exit(1);
    Result := Fschedule.LoopCount - FcurrentLoop + 1;
    if Result < 1 then
        Result := 1;
    if Result > Fschedule.LoopCount then
        Result := Fschedule.LoopCount;
end;

function TGnauralSynth.getPlaybackPosition: Double;
var
    pendingSeek : Int64;
begin
    // seek() only REQUESTS a seek (FseekTarget); the render loop applies it to FcurrentSampleCount
    // on its next pass. Until then FcurrentSampleCount still holds the pre-seek position, and the
    // control loop in GnauralApp would report THAT as playback progress — the host then saw the
    // playhead jump back to the old spot for one tick before the seek took effect
    // (measured 2026-07-15: seek to 16.494 emitted 0 -> 16.494 -> 0.077 -> 16.623).
    // While a seek is pending, the target IS the playback position as far as the outside world is
    // concerned. Read the field once: the render thread may clear it at any moment.
    pendingSeek := FseekTarget;
    if pendingSeek >= 0 then
        Result := pendingSeek / BB_AUDIOSAMPLERATE
    else
        Result := FcurrentSampleCount / BB_AUDIOSAMPLERATE;
end;

function TGnauralSynth.isCompleted: Boolean;
begin
    Result := Fcompleted;
end;

function TGnauralSynth.getVoiceCount: Integer;
begin
    Result := FvoiceCount;
end;

{*******************************************************************************
* setRenderLimitSeconds (NP-D20) — бюджет офлайн-рендера, см. объявление FrenderLimitFrames.
*
* Число кадров вычисляется ЗДЕСЬ из секунд, пришедших флагом: ни одной подобранной константы в
* Pascal нет и быть не должно — длительность задают Настройки «Новый проект» (NP-D16).
*
* Предел бесконечного воспроизведения (не этого бюджета, а самого счётчика): FcurrentSampleCount —
* Cardinal, и при 44100 кадрах в секунду он переполняется через 2^32/44100 ≈ 97 392 с ≈ 27 часов
* непрерывной игры. Проверок переполнения в сборке нет (fpc-x64.cfg без -Co/-Cr), так что счётчик
* молча завернётся. Для расписания БЕЗ длительности это безвредно: его голоса (молчащие и
* одноточечные) счётчиком ничего не адресуют — ни entry, ни позицию PCM, — а звук держится на
* значениях entry 0. Заметно станет только по позиции воспроизведения в событиях прогресса.
*******************************************************************************}
procedure TGnauralSynth.setRenderLimitSeconds(aSeconds: Double);
begin
    if aSeconds <= 0 then
        FrenderLimitFrames := 0
    else
        FrenderLimitFrames := Round(aSeconds * BB_AUDIOSAMPLERATE);
end;

{*******************************************************************************
* plannedRenderFrames (SLW-D7) — the frames a whole render to a file writes, from the same rules the
* writers follow:
*   - a budget of --fallback-duration is written exactly (the last chunk is cut to it);
*   - otherwise every writer asks fillBuffer for whole 4096-frame chunks until isCompleted. A loop
*     wraps on the first update tick whose counter is past the loop end, i.e. a loop is
*     C = (FloopEndFrame div 16 + 1) * 16 frames, and the render completes on the frame L * C of the
*     last loop (L = LoopCount; fillBuffer completes after one loop when LoopCount <= 0). That frame
*     lies in chunk (L * C) div 4096, which is written whole: (that + 1) * 4096 frames. The render by
*     time writes the same — its segments are whole blocks of 65536 and the rest starts there in the
*     same chunks.
* The lock of SLW1.3 holds it to the data of the written files (-o, --range, --fallback-duration,
* <loops> > 1).
*******************************************************************************}
function TGnauralSynth.plannedRenderFrames: Int64;
const
    WRITER_CHUNK = 4096;
begin
    if FrenderLimitFrames > 0 then
        Exit(FrenderLimitFrames);
    if FfirstTimedVoice < 0 then
        Exit(-1);
    Result := (finishFrame div WRITER_CHUNK + 1) * WRITER_CHUNK;
end;

{*******************************************************************************
* pulseVoiceName (SLW-D7) — "voice #<index> id=<id> <description>"; a PCM voice's description is
* its clip, so the pulse names the file a stalled voice reads.
*******************************************************************************}
function TGnauralSynth.pulseVoiceName(aV: Integer): string;
var
    voice: TVoice;
begin
    voice := Fschedule.getVoice(aV);
    Result := 'voice #' + IntToStr(aV) + ' id=' + IntToStr(voice.Id);
    if voice.Description <> '' then
        Result := Result + ' ' + voice.Description;
end;

procedure TGnauralSynth.pushExternalEntry(aVoiceIndex: Integer;
    aBaseFreq, aBeatFreq, aVolL, aVolR: Double;
    aTransitionTimeSec, aDurationSec: Double);
var
    glideSamples, durSamples: Cardinal;
begin
    if (aVoiceIndex < 0) or (aVoiceIndex >= FvoiceCount) then
        Exit;
    if not Fschedule.getVoice(aVoiceIndex).IsExternalStdin then
        Exit;

    if aTransitionTimeSec > 0 then
        glideSamples := Round(aTransitionTimeSec * BB_AUDIOSAMPLERATE)
    else
        glideSamples := 0;
    if aDurationSec > 0 then
        durSamples := Round(aDurationSec * BB_AUDIOSAMPLERATE)
    else
        durSamples := 0;

    // Seqlock write: odd seq = write in progress, even seq = ready
    TInterlocked.Increment(FvoiceStates[aVoiceIndex].FextPendSeq);
    ReadWriteBarrier;                              // prevent data writes reordering before the odd-seq store
    FvoiceStates[aVoiceIndex].FextPendBase  := aBaseFreq;
    FvoiceStates[aVoiceIndex].FextPendBeat  := aBeatFreq;
    FvoiceStates[aVoiceIndex].FextPendVolL  := aVolL;
    FvoiceStates[aVoiceIndex].FextPendVolR  := aVolR;
    FvoiceStates[aVoiceIndex].FextPendGlide := glideSamples;
    FvoiceStates[aVoiceIndex].FextPendDur   := durSamples;
    ReadWriteBarrier;
    TInterlocked.Increment(FvoiceStates[aVoiceIndex].FextPendSeq);
end;

end.
