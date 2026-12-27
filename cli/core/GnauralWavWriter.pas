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
     ***************************************************************************}
    TWavWriter = class
private
    Fsynth                  : TGnauralSynth;
    Fstream                 : TStream;

    procedure   writeFrames(aSamples: Pointer; aFrames: Integer);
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

procedure TWavWriter.writeFrames(aSamples: Pointer; aFrames: Integer);
begin
    Fstream.WriteBuffer(aSamples^, aFrames * WAV_BLOCK_ALIGN);
end;

procedure TWavWriter.renderToFile(const aFileName: string);
var
    fs: TFileStream;
    dataSize: Cardinal;
begin
    fs := TFileStream.Create(aFileName, fmCreate);
    try
        // Write placeholder header (44 bytes; patched at end)
        writeHeader(fs, 0);

        Fstream := fs;
        try
            Fsynth.renderToSink(@writeFrames, resolveRenderThreads);
        finally
            Fstream := nil;
        end;
        dataSize := Cardinal(fs.Position - 44);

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
    // GRS-D9: a forced-sequential override (GNAURAL_RENDER_THREADS=1) means "no range", as before.
    if threads <= 1 then
        Exit(False);

    fs := TFileStream.Create(aFileName, fmCreate);
    try
        writeHeader(fs, 0);
        Fstream := fs;
        try
            Result := Fsynth.renderRangeToSink(@writeFrames, threads, aStartFrame, aEndFrame,
                aFirstFrame, aFrameCount);
        finally
            Fstream := nil;
        end;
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
