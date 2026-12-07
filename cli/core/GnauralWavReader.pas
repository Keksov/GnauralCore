unit GnauralWavReader;

{$mode objfpc}{$H+}

interface

uses
    SysUtils, Classes;

const
    WAV_TARGET_RATE         = 44100;

type
    TIntegerDynArray = array of Integer;

    { EPM-D3 (engine-pcm-memory): where the 16-bit PCM samples of a WAV lie and how they are read.
      readWavLayout fills it from the stream; the chunk walk, the format rules and every refusal
      text are the ones loadWavFile always had — the copy (loadWavFile) and the memory map
      (GnauralPcmSource) read the same file through this one parser, not two. }
    TWavLayout = record
        channels            : Integer;      // 1 or 2
        sampleRate          : Cardinal;
        dataOffset          : Int64;        // first byte of the data chunk payload in the file
        dataSize            : Cardinal;     // payload bytes (the chunk size)
    end;

    { EPM-D3: the samples of one WAV as the synth reads them — frame i at 44 100 Hz -> (L, R).
      Samples points at the data payload (a buffer of the copy, or the mapped view). }
    TWavFrameSource = record
        samples             : PSmallInt;
        channels            : Integer;      // 1 -> L = R
        srcCount            : Integer;      // whole frames in the payload
        resample            : Boolean;      // sampleRate <> 44 100
        ratio               : Double;       // sampleRate / 44 100
        frameCount          : Integer;      // frames at 44 100 Hz
    end;

{ Walks the chunks of aStream (positioned anywhere; it is rewound) and validates the format.
  Raises the same exceptions, with the same text, as loadWavFile always did — including the
  EReadError of a data chunk longer than the file, which loadWavFile raised by reading it. }
procedure readWavLayout(aStream: TStream; const aFileName: string; out aLayout: TWavLayout);

{ Describes the payload at aSamples (aLayout.dataSize bytes) for wavFrame. }
procedure wavFrameSourceInit(out aSrc: TWavFrameSource; aSamples: PSmallInt; const aLayout: TWavLayout);

{ Frame aIndex (0..frameCount-1) at 44 100 Hz: direct, or the linear interpolation loadWavFile
  always computed — the same expressions in the same order, so the values are bit-identical. }
procedure wavFrame(const aSrc: TWavFrameSource; aIndex: Integer; out aL, aR: SmallInt); inline;
procedure wavResampledFrame(const aSrc: TWavFrameSource; aIndex: Integer; out aL, aR: SmallInt);

{ Loads a 16-bit PCM WAV file (mono or stereo, any sample rate) and returns
  packed stereo samples as Integer array: (Left shl 16) or (Right and $FFFF).
  Resamples to 44100 Hz if necessary using linear interpolation. }
function  loadWavFile(const aFileName: string): TIntegerDynArray;

implementation

uses
    RtlConsts;

type
    TRiffHeader = packed record
        riffId              : array[0..3] of AnsiChar;
        fileSize            : Cardinal;
        waveId              : array[0..3] of AnsiChar;
    end;

    TChunkHeader = packed record
        chunkId             : array[0..3] of AnsiChar;
        chunkSize           : Cardinal;
    end;

    TFmtChunk = packed record
        audioFormat         : Word;
        numChannels         : Word;
        sampleRate          : Cardinal;
        byteRate            : Cardinal;
        blockAlign          : Word;
        bitsPerSample       : Word;
    end;

procedure readWavLayout(aStream: TStream; const aFileName: string; out aLayout: TWavLayout);
var
    riff: TRiffHeader;
    chunk: TChunkHeader;
    fmt: TFmtChunk;
    id: string;
    pos: Int64;
    fmtFound, dataFound: Boolean;
begin
    FillChar(aLayout, SizeOf(aLayout), 0);
    aStream.Position := 0;

    // Read RIFF header
    if aStream.Size < SizeOf(TRiffHeader) then
        raise Exception.Create('WAV file too small');
    aStream.ReadBuffer(riff, SizeOf(riff));
    if (riff.riffId <> 'RIFF') or (riff.waveId <> 'WAVE') then
        raise Exception.CreateFmt('Not a valid WAV file: %s', [aFileName]);

    fmtFound := False;
    dataFound := False;
    FillChar(fmt, SizeOf(fmt), 0);

    // Walk chunks
    while aStream.Position < aStream.Size - SizeOf(TChunkHeader) + 1 do
    begin
        aStream.ReadBuffer(chunk, SizeOf(chunk));
        id := string(chunk.chunkId[0]) + string(chunk.chunkId[1]) +
              string(chunk.chunkId[2]) + string(chunk.chunkId[3]);

        if id = 'fmt ' then
        begin
            if chunk.chunkSize < SizeOf(TFmtChunk) then
                raise Exception.Create('WAV fmt chunk too small');
            aStream.ReadBuffer(fmt, SizeOf(TFmtChunk));
            // Skip extra fmt bytes
            if chunk.chunkSize > SizeOf(TFmtChunk) then
                aStream.Seek(Int64(chunk.chunkSize) - SizeOf(TFmtChunk), soCurrent);
            fmtFound := True;
        end
        else if id = 'data' then
        begin
            if not fmtFound then
                raise Exception.Create('WAV data chunk before fmt chunk');
            // loadWavFile read the payload right here (ReadBuffer), and a chunk longer than the
            // file failed with ReadBuffer's own error. Nobody reads it here, so say it the same way.
            if aStream.Position + Int64(chunk.chunkSize) > aStream.Size then
                raise EReadError.Create(SReadError);
            aLayout.dataOffset := aStream.Position;
            aLayout.dataSize := chunk.chunkSize;
            dataFound := True;
            Break;
        end
        else
        begin
            // Skip unknown chunk (pad to even)
            pos := Int64(chunk.chunkSize);
            if pos mod 2 = 1 then
                Inc(pos);
            aStream.Seek(pos, soCurrent);
        end;
    end;

    if not fmtFound then
        raise Exception.CreateFmt('WAV file missing fmt chunk: %s', [aFileName]);
    if not dataFound then
        raise Exception.CreateFmt('WAV file missing data chunk: %s', [aFileName]);
    if fmt.audioFormat <> 1 then
        raise Exception.CreateFmt('WAV file is not PCM format (format=%d): %s', [fmt.audioFormat, aFileName]);
    if (fmt.bitsPerSample <> 16) then
        raise Exception.CreateFmt('WAV file is not 16-bit (bits=%d): %s', [fmt.bitsPerSample, aFileName]);
    if (fmt.numChannels < 1) or (fmt.numChannels > 2) then
        raise Exception.CreateFmt('WAV file has unsupported channel count (%d): %s', [fmt.numChannels, aFileName]);

    aLayout.channels := fmt.numChannels;
    aLayout.sampleRate := fmt.sampleRate;
end;

procedure wavFrameSourceInit(out aSrc: TWavFrameSource; aSamples: PSmallInt; const aLayout: TWavLayout);
var
    n: Integer;
begin
    aSrc.samples := aSamples;
    aSrc.channels := aLayout.channels;
    aSrc.srcCount := Integer(aLayout.dataSize div Cardinal(aLayout.channels * 2));  // 2 bytes per sample
    aSrc.resample := aLayout.sampleRate <> WAV_TARGET_RATE;
    aSrc.ratio := 1;
    if not aSrc.resample then
        aSrc.frameCount := aSrc.srcCount
    else
    begin
        aSrc.ratio := Double(aLayout.sampleRate) / Double(WAV_TARGET_RATE);
        n := Trunc(Double(aSrc.srcCount) / aSrc.ratio);
        if n < 1 then
            n := 1;
        // An empty payload at another rate: the old loop produced one frame by reading index -1
        // (before the buffer) — there is no such sample to give. No frames, as at 44 100 Hz.
        if aSrc.srcCount = 0 then
            n := 0;
        aSrc.frameCount := n;
    end;
end;

procedure wavResampledFrame(const aSrc: TWavFrameSource; aIndex: Integer; out aL, aR: SmallInt);
var
    srcIdx, frac: Double;
    idx0, idx1: Integer;
    srcL0, srcR0, srcL1, srcR1: SmallInt;
begin
    srcIdx := Double(aIndex) * aSrc.ratio;
    idx0 := Trunc(srcIdx);
    frac := srcIdx - idx0;
    idx1 := idx0 + 1;
    if idx0 >= aSrc.srcCount then
        idx0 := aSrc.srcCount - 1;
    if idx1 >= aSrc.srcCount then
        idx1 := aSrc.srcCount - 1;

    if aSrc.channels = 2 then
    begin
        srcL0 := aSrc.samples[PtrInt(idx0) * 2];
        srcR0 := aSrc.samples[PtrInt(idx0) * 2 + 1];
        srcL1 := aSrc.samples[PtrInt(idx1) * 2];
        srcR1 := aSrc.samples[PtrInt(idx1) * 2 + 1];
    end
    else
    begin
        srcL0 := aSrc.samples[idx0];
        srcR0 := srcL0;
        srcL1 := aSrc.samples[idx1];
        srcR1 := srcL1;
    end;

    aL := SmallInt(Round(Double(srcL0) + frac * (Double(srcL1) - Double(srcL0))));
    aR := SmallInt(Round(Double(srcR0) + frac * (Double(srcR1) - Double(srcR0))));
end;

procedure wavFrame(const aSrc: TWavFrameSource; aIndex: Integer; out aL, aR: SmallInt);
begin
    if aSrc.resample then
        wavResampledFrame(aSrc, aIndex, aL, aR)
    else if aSrc.channels = 2 then
    begin
        aL := aSrc.samples[PtrInt(aIndex) * 2];
        aR := aSrc.samples[PtrInt(aIndex) * 2 + 1];
    end
    else
    begin
        aL := aSrc.samples[aIndex];
        aR := aL;
    end;
end;

function loadWavFile(const aFileName: string): TIntegerDynArray;
var
    fs: TFileStream;
    layout: TWavLayout;
    src: TWavFrameSource;
    rawBuf: PSmallInt;
    i: Integer;
    sL, sR: SmallInt;
begin
    Result := nil;

    if not FileExists(aFileName) then
        raise Exception.CreateFmt('WAV file not found: %s', [aFileName]);

    fs := TFileStream.Create(aFileName, fmOpenRead or fmShareDenyNone);
    try
        readWavLayout(fs, aFileName, layout);

        GetMem(rawBuf, layout.dataSize);
        try
            fs.Position := layout.dataOffset;
            fs.ReadBuffer(rawBuf^, layout.dataSize);

            wavFrameSourceInit(src, rawBuf, layout);
            SetLength(Result, src.frameCount);
            for i := 0 to src.frameCount - 1 do
            begin
                wavFrame(src, i, sL, sR);
                Result[i] := (Integer(sL) shl 16) or (Integer(sR) and $FFFF);
            end;
        finally
            FreeMem(rawBuf);
        end;

    finally
        fs.Free;
    end;
end;

end.
