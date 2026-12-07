unit GnauralPcmSource;

{
  engine-pcm-memory EPM1.1 (F-0139): the samples of a PCM voice — a memory-mapped WAV, not a copy.

  Why: every render process (the full render, every graph chunk, every solo set) loaded each PCM
  voice's whole WAV into a private packed copy (array of Integer, mono doubled to stereo): 221 MB
  per process on Forest whatever was being rendered, 13 processes at once during T-05. A mapped
  view costs no private memory: the pages are the file's, every process that maps the file shares
  them, and the system drops and re-reads them instead of swapping.

  Contract (EPM-D1..EPM-D3, EPM-D5, EPM-D7):
    - TPcmSource is the one way the synth reads a PCM voice: frame i (44 100 Hz) -> (L, R), and
      FrameCount (0 = no data — the old Length(FpcmData) = 0);
    - a .wav file is parsed by GnauralWavReader.readWavLayout (the chunk walk, the format rules and
      the refusal texts loadWavFile always had) and read through wavFrame (the same expressions,
      the interpolation of another sample rate included) — so the values handed to the synth are
      bit-identical to the old packed copy;
    - the file is opened GENERIC_READ with FILE_SHARE_READ | FILE_SHARE_DELETE through CreateFileW
      (the RTL does not turn a path into UTF-16 by itself) and stays open, mapped, until
      pcmSourceRelease (the synth's destructor): the project folder can still be deleted while a
      render reads it; a writer in place gets a sharing violation instead of mixing two contents;
    - one mapping per voice: two voices of one file map it twice — the system shares the pages,
      so it costs no more memory than one;
    - anything else (flac/ogg/mp3/opus through sndfile.dll) keeps the old private copy.

  EPM-D5: the OS calls of the mapping live only here. The engine is built for win64 only; elsewhere
  every file is copied (PCM_MAP_AVAILABLE = False at compile time) until the engine is built for
  that OS (plan linux-macos — fpmmap there).

  EPM-D6: processPeakPrivateBytes — the process's own peak of private memory, for the line a render
  to a file prints at its end.
}

{$mode objfpc}{$H+}

interface

uses
    SysUtils, Classes,
    GnauralWavReader,
    GnauralAudioFileReader;

const
{$IFDEF MSWINDOWS}
    PCM_MAP_AVAILABLE = True;
{$ELSE}
    PCM_MAP_AVAILABLE = False;
    {$NOTE GnauralPcmSource: no memory map on this OS - PCM voices keep a private copy (EPM-D5)}
{$ENDIF}

type
    TPcmSourceMode = (pcmNone, pcmCopied, pcmMapped);

    TPcmSource = record
        Mode                : TPcmSourceMode;
        FrameCount          : Cardinal;             // 0 = no data
        PackedData            : TIntegerDynArray;     // pcmCopied: (L shl 16) or (R and $FFFF)
        Wav                 : TWavFrameSource;      // pcmMapped: samples inside the view
        FileHandle          : THandle;
        MapHandle           : THandle;
        View                : Pointer;
    end;

{ Opens aFileName as the voice's samples: mapped when it is a WAV and the OS can map, copied
  otherwise. Raises (with the old texts for a WAV it refuses); aSrc is left empty on a raise. }
procedure pcmSourceLoad(var aSrc: TPcmSource; const aFileName: string);

{ Unmaps, closes, frees; aSrc becomes empty (FrameCount 0). Safe on an empty or zeroed source. }
procedure pcmSourceRelease(var aSrc: TPcmSource);

{ Frame aIndex < FrameCount. }
procedure pcmSourceFrame(const aSrc: TPcmSource; aIndex: Cardinal; out aL, aR: SmallInt); inline;

function  pcmSourceModeName(aMode: TPcmSourceMode): string;

{ EPM-D6: peak private memory (commit) of this process in bytes; -1 where unknown. }
function  processPeakPrivateBytes: Int64;

implementation

{$IFDEF MSWINDOWS}
uses
    Windows;

type
    {$PACKRECORDS C}
    TProcessMemoryCounters = record
        cb                          : DWORD;
        PageFaultCount              : DWORD;
        PeakWorkingSetSize          : SIZE_T;
        WorkingSetSize              : SIZE_T;
        QuotaPeakPagedPoolUsage     : SIZE_T;
        QuotaPagedPoolUsage         : SIZE_T;
        QuotaPeakNonPagedPoolUsage  : SIZE_T;
        QuotaNonPagedPoolUsage      : SIZE_T;
        PagefileUsage               : SIZE_T;
        PeakPagefileUsage           : SIZE_T;
    end;
    {$PACKRECORDS DEFAULT}

function K32GetProcessMemoryInfo(aProcess: THandle; var aCounters: TProcessMemoryCounters;
    aSize: DWORD): BOOL; stdcall; external 'kernel32.dll';
{$ENDIF}

procedure pcmSourceRelease(var aSrc: TPcmSource);
begin
{$IFDEF MSWINDOWS}
    if aSrc.View <> nil then
        UnmapViewOfFile(aSrc.View);
    if aSrc.MapHandle <> 0 then
        CloseHandle(aSrc.MapHandle);
    if (aSrc.FileHandle <> 0) and (aSrc.FileHandle <> INVALID_HANDLE_VALUE) then
        CloseHandle(aSrc.FileHandle);
{$ENDIF}
    aSrc.View := nil;
    aSrc.MapHandle := 0;
    aSrc.FileHandle := 0;
    SetLength(aSrc.PackedData, 0);
    FillChar(aSrc.Wav, SizeOf(aSrc.Wav), 0);
    aSrc.FrameCount := 0;
    aSrc.Mode := pcmNone;
end;

{$IFDEF MSWINDOWS}
procedure mapWavFile(var aSrc: TPcmSource; const aFileName: string);
var
    fileH, mapH: THandle;
    view: Pointer;
    stream: THandleStream;
    layout: TWavLayout;
begin
    fileH := CreateFileW(PWideChar(UnicodeString(aFileName)), GENERIC_READ,
        FILE_SHARE_READ or FILE_SHARE_DELETE, nil, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, 0);
    if fileH = INVALID_HANDLE_VALUE then
        raise Exception.CreateFmt('Cannot open audio file (error %d): %s', [GetLastError, aFileName]);
    mapH := 0;
    view := nil;
    try
        // The header through the same parser loadWavFile uses, over this very handle.
        stream := THandleStream.Create(fileH);
        try
            readWavLayout(stream, aFileName, layout);
        finally
            stream.Free;
        end;

        wavFrameSourceInit(aSrc.Wav, nil, layout);
        if aSrc.Wav.frameCount > 0 then
        begin
            mapH := CreateFileMappingW(fileH, nil, PAGE_READONLY, 0, 0, nil);
            if mapH = 0 then
                raise Exception.CreateFmt('Cannot map audio file (error %d): %s', [GetLastError, aFileName]);
            view := MapViewOfFile(mapH, FILE_MAP_READ, 0, 0, 0);
            if view = nil then
                raise Exception.CreateFmt('Cannot view audio file (error %d): %s', [GetLastError, aFileName]);
        end;
    except
        if view <> nil then
            UnmapViewOfFile(view);
        if mapH <> 0 then
            CloseHandle(mapH);
        CloseHandle(fileH);
        FillChar(aSrc.Wav, SizeOf(aSrc.Wav), 0);
        raise;
    end;

    if aSrc.Wav.frameCount = 0 then
    begin
        // Nothing to play (an empty data chunk): the old loader gave an empty array, and the voice
        // stayed without data. Nothing is held open for it.
        CloseHandle(fileH);
        FillChar(aSrc.Wav, SizeOf(aSrc.Wav), 0);
        Exit;
    end;

    aSrc.FileHandle := fileH;
    aSrc.MapHandle := mapH;
    aSrc.View := view;
    aSrc.Wav.samples := PSmallInt(PByte(view) + layout.dataOffset);
    aSrc.FrameCount := Cardinal(aSrc.Wav.frameCount);
    aSrc.Mode := pcmMapped;
end;
{$ENDIF}

procedure pcmSourceLoad(var aSrc: TPcmSource; const aFileName: string);
begin
    pcmSourceRelease(aSrc);
    try
        checkAudioFileExists(aFileName);
{$IFDEF MSWINDOWS}
        if isWavFileName(aFileName) then
        begin
            mapWavFile(aSrc, aFileName);
            Exit;
        end;
{$ENDIF}
        aSrc.PackedData := loadAudioFile(aFileName);
        aSrc.FrameCount := Cardinal(Length(aSrc.PackedData));
        if aSrc.FrameCount > 0 then
            aSrc.Mode := pcmCopied
        else
            SetLength(aSrc.PackedData, 0);
    except
        pcmSourceRelease(aSrc);
        raise;
    end;
end;

procedure pcmSourceFrame(const aSrc: TPcmSource; aIndex: Cardinal; out aL, aR: SmallInt);
begin
    if aSrc.Mode = pcmMapped then
        wavFrame(aSrc.Wav, Integer(aIndex), aL, aR)
    else
    begin
        aL := SmallInt(aSrc.PackedData[aIndex] shr 16);
        aR := SmallInt(aSrc.PackedData[aIndex]);
    end;
end;

function pcmSourceModeName(aMode: TPcmSourceMode): string;
begin
    case aMode of
        pcmMapped: Result := 'mapped';
        pcmCopied: Result := 'copied';
    else
        Result := 'none';
    end;
end;

function processPeakPrivateBytes: Int64;
{$IFDEF MSWINDOWS}
var
    counters: TProcessMemoryCounters;
begin
    FillChar(counters, SizeOf(counters), 0);
    counters.cb := SizeOf(counters);
    if K32GetProcessMemoryInfo(GetCurrentProcess, counters, SizeOf(counters)) then
        Result := Int64(counters.PeakPagefileUsage)
    else
        Result := -1;
end;
{$ELSE}
begin
    Result := -1;
end;
{$ENDIF}

end.
