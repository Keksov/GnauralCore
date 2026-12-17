unit GnauralWavWriter;

{$mode objfpc}{$H+}

interface

uses
    SysUtils, Classes,
    GnauralSynth,
    GnauralVoiceSynth,
    GnauralPulse;

type
    {***************************************************************************
     * TWavWriter
     *   Renders a TGnauralSynth to a 16-bit stereo 44100 Hz WAV file.
     *   Calls fillBuffer in a tight loop (offline, faster than real-time).
     ***************************************************************************}
    TWavWriter = class
private
    Fsynth                  : TGnauralSynth;

    procedure   writeHeader(aStream: TStream; aDataSize: Cardinal);

public
    constructor Create(aSynth: TGnauralSynth);
    destructor  Destroy; override;

    procedure   renderToFile(const aFileName: string);

    // IR2.1 (incremental-resynth): write a WAV holding ONLY frames [aStartFrame, aEndFrame) of the
    // render — byte-identical to that slice of renderToFile's output, so it can be spliced into a
    // cached full render. aFirstFrame / aFrameCount report the window actually produced (the bounds
    // are snapped to the update-tick grid and a window touching the tail runs to the end). False =
    // the schedule does not qualify for the ranged path; the caller must render in full.
    function    renderRangeToFile(const aFileName: string;
                    aStartFrame, aEndFrame: Int64;
                    out aFirstFrame, aFrameCount: Int64): Boolean;
    end;

// Worker count for the offline render: auto (cores-1), overridable via GNAURAL_RENDER_THREADS
// (1 = force the sequential path). Shared by the full and the ranged render (PS3.1 / IR2.1).
function resolveRenderThreads: Integer;

implementation

const
    WAV_SAMPLE_RATE         = BB_AUDIOSAMPLERATE;   // 44100
    WAV_CHANNELS            = 2;
    WAV_BITS_PER_SAMPLE     = 16;
    WAV_BLOCK_ALIGN         = WAV_CHANNELS * (WAV_BITS_PER_SAMPLE div 8); // 4
    WAV_BYTE_RATE           = WAV_SAMPLE_RATE * WAV_BLOCK_ALIGN;          // 176400
    RENDER_FRAMES           = 4096;

{*******************************************************************************
* resolveRenderThreads
*******************************************************************************}
function resolveRenderThreads: Integer;
begin
    Result := StrToIntDef(GetEnvironmentVariable('GNAURAL_RENDER_THREADS'), 0);
    if Result <= 0 then
    begin
        Result := Integer(TThread.ProcessorCount) - 1;
        if Result < 1 then
            Result := 1;
    end;
end;

{ TWavWriter }

constructor TWavWriter.Create(aSynth: TGnauralSynth);
begin
    inherited Create;
    Fsynth := aSynth;
end;

destructor TWavWriter.Destroy;
begin
    inherited Destroy;
end;

procedure TWavWriter.writeHeader(aStream: TStream; aDataSize: Cardinal);
var
    w16: Word;
    d32: Cardinal;
begin
    // RIFF header
    aStream.WriteBuffer('RIFF', 4);
    d32 := 36 + aDataSize;
    aStream.WriteBuffer(d32, 4);
    aStream.WriteBuffer('WAVE', 4);

    // fmt sub-chunk
    aStream.WriteBuffer('fmt ', 4);
    d32 := 16;                          // PCM sub-chunk size
    aStream.WriteBuffer(d32, 4);
    w16 := 1;                           // PCM format
    aStream.WriteBuffer(w16, 2);
    w16 := WAV_CHANNELS;
    aStream.WriteBuffer(w16, 2);
    d32 := WAV_SAMPLE_RATE;
    aStream.WriteBuffer(d32, 4);
    d32 := WAV_BYTE_RATE;
    aStream.WriteBuffer(d32, 4);
    w16 := WAV_BLOCK_ALIGN;
    aStream.WriteBuffer(w16, 2);
    w16 := WAV_BITS_PER_SAMPLE;
    aStream.WriteBuffer(w16, 2);

    // data sub-chunk header
    aStream.WriteBuffer('data', 4);
    aStream.WriteBuffer(aDataSize, 4);
end;

procedure TWavWriter.renderToFile(const aFileName: string);
var
    fs: TFileStream;
    buf: array[0..RENDER_FRAMES * WAV_CHANNELS - 1] of SmallInt;
    dataSize: Cardinal;
    chunkBytes: Cardinal;
    threads: Integer;
    framesLeft: Int64;
    take: Integer;
begin
    fs := TFileStream.Create(aFileName, fmCreate);
    try
        // Write placeholder header (44 bytes; patched at end)
        writeHeader(fs, 0);

        // PS3.1 (synth-parallel-render): the voice-parallel offline path when the schedule qualifies
        // (single-loop, all binaural/PCM); else the sequential loop. Bit-identical either way
        // (verified: sha256-equal outputs). Default = auto (cores-1); GNAURAL_RENDER_THREADS
        // overrides (1 = force the sequential path). WAV only — the FLAC export path stays
        // sequential (PS-D9: libsndfile writes via its own handle, not a TStream, and export is
        // not the latency pain the spectrogram render is).
        threads := resolveRenderThreads;
        framesLeft := Fsynth.RenderLimitFrames;
        // SLW-D7: what this render writes, whichever path below takes it; each chunk of a
        // sequential path is a unit of work of the pulse (the parallel one counts its own).
        pulseSetTotal(Fsynth.plannedRenderFrames);
        if framesLeft > 0 then
        begin
            pulseWhat('all voices (sequential)');
            // NP-D20 (new-project, владелец 2026-09-16, п.17): у расписания без длительности своего
            // конца нет — isCompleted не наступит никогда. Длину задаёт --fallback-duration, и
            // пишется РОВНО она: цикл считает кадры, а не ждёт завершения. Последний кусок урезан
            // по остатку, поэтому длина файла — точное число кадров, а не округление до 4096.
            // Параллельный путь сюда не заходит: renderOfflineData на таком расписании отказывает
            // (нет ни одного голоса с длительностью — FfirstTimedVoice = -1, NP-D40).
            dataSize := 0;
            while framesLeft > 0 do
            begin
                take := RENDER_FRAMES;
                if framesLeft < take then
                    take := Integer(framesLeft);
                Fsynth.fillBuffer(@buf[0], Cardinal(take));
                chunkBytes := Cardinal(take) * WAV_BLOCK_ALIGN;
                fs.WriteBuffer(buf, chunkBytes);
                Inc(dataSize, chunkBytes);
                Dec(framesLeft, take);
                pulseAddDone(take);
                pulseTick;
            end;
        end
        else if Fsynth.renderOfflineData(fs, threads) then
            dataSize := Cardinal(fs.Position - 44)
        else
        begin
            dataSize := 0;
            pulseWhat('all voices (sequential)');
            while not Fsynth.isCompleted do
            begin
                Fsynth.fillBuffer(@buf[0], RENDER_FRAMES);
                chunkBytes := RENDER_FRAMES * WAV_BLOCK_ALIGN;
                fs.WriteBuffer(buf, chunkBytes);
                Inc(dataSize, chunkBytes);
                pulseAddDone(RENDER_FRAMES);
                pulseTick;
            end;
        end;

        // Patch header with actual data size
        fs.Position := 0;
        writeHeader(fs, dataSize);
    finally
        fs.Free;
    end;
end;

{*******************************************************************************
* renderRangeToFile (IR2.1)
*******************************************************************************}
function TWavWriter.renderRangeToFile(const aFileName: string;
    aStartFrame, aEndFrame: Int64;
    out aFirstFrame, aFrameCount: Int64): Boolean;
var
    fs: TFileStream;
    dataSize: Cardinal;
    threads: Integer;
begin
    aFirstFrame := 0;
    aFrameCount := 0;
    threads := resolveRenderThreads;
    // The ranged path IS the parallel path (it seeds the same per-voice state parRenderVoice
    // consumes), so a forced-sequential override or an unqualified schedule means "no range".
    if threads <= 1 then
        Exit(False);

    fs := TFileStream.Create(aFileName, fmCreate);
    try
        writeHeader(fs, 0);
        Result := Fsynth.renderOfflineRange(fs, threads, aStartFrame, aEndFrame,
            aFirstFrame, aFrameCount);
        if not Result then
            Exit;
        dataSize := Cardinal(fs.Position - 44);
        fs.Position := 0;
        writeHeader(fs, dataSize);
    finally
        fs.Free;
    end;
end;

end.
