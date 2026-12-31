unit GnauralAudioOutput;

{$mode objfpc}{$H+}

interface

uses
    SysUtils, CTypes,
    uos_portaudio,
    GnauralSynth;

type
    {***************************************************************************
     * TAudioOutput
     ***************************************************************************}
    TAudioOutput = class
private
    Fsynth                  : TGnauralSynth;
    Fstream                 : PPaStream;
    Finitialized            : Boolean;

    function    openStream: PaError;
    function    latencyMs: Integer;

public
    constructor Create(aSynth: TGnauralSynth);
    destructor  Destroy; override;

    procedure   start;
    procedure   stop;
    procedure   waitUntilDone;

    { How much sound the open device holds ahead, as PortAudio reports it. }
    property    OutputLatencyMs: Integer read latencyMs;
    end;

implementation

uses
    Math,
    GnauralSoundLibs;

{*******************************************************************************
* enterSoundLibrary
* A C library counts on masked floating point exceptions, and FPC unmasks three
* of them: on macOS opening the output device divides by zero somewhere in
* CoreAudio, and the engine died of EZeroDivide. A thread the library starts on
* Linux takes the mask of the one that starts it. Returns the mask to give back.
*******************************************************************************}
function enterSoundLibrary: TFPUExceptionMask;
begin
    Result := GetExceptionMask;
    {$ifdef UNIX}
    SetExceptionMask([exInvalidOp, exDenormalized, exZeroDivide, exOverflow, exUnderflow, exPrecision]);
    {$endif}
end;

{*******************************************************************************
* leaveSoundLibrary
*******************************************************************************}
procedure leaveSoundLibrary(const aMask: TFPUExceptionMask);
begin
    {$ifdef UNIX}
    ClearExceptions(False);
    SetExceptionMask(aMask);
    {$endif}
end;

// Standalone cdecl PortAudio callback — calls synth.fillBuffer
function portAudioCallback(
    aInput      : Pointer;
    aOutput     : Pointer;
    aFrameCount : CULong;
    aTimeInfo   : PPaStreamCallbackTimeInfo;
    aStatusFlags: PaStreamCallbackFlags;
    aUserData   : Pointer): CInt32; cdecl;
begin
    TGnauralSynth(aUserData).fillBuffer(aOutput, aFrameCount);
    Result := Ord(paContinue);
end;

{$ifdef LINUX}
const
    { For ALSA's "default" device PortAudio takes a buffer of 43 ms, two periods, so the callback may be late by
      21 ms at most: on a busy CPU it is later, the device runs dry, and every such gap is a click (F-0188).
      180 ms is what PortAudio itself takes for the default device on Windows. The price is the same as
      there: a pause or a volume change is heard that much later. }
    MIN_OUTPUT_LATENCY_SEC = 0.18;
{$endif}

{ TAudioOutput }

{*******************************************************************************
* openStream
* Stereo, 16-bit, 44100 Hz on the default device; PortAudio chooses the size of a buffer.
*******************************************************************************}
function TAudioOutput.openStream: PaError;
{$ifdef LINUX}
var
    params: PaStreamParameters;
begin
    FillChar(params, SizeOf(params), 0);
    params.device := Pa_GetDefaultOutputDevice();
    if params.device = paNoDevice then
        Exit(Ord(paDeviceUnavailable));
    params.channelCount := 2;
    params.sampleFormat := paInt16;
    params.suggestedLatency := Max(MIN_OUTPUT_LATENCY_SEC,
        Pa_GetDeviceInfo(params.device)^.defaultHighOutputLatency);
    Result := Pa_OpenStream(@Fstream, nil, @params, 44100, paFramesPerBufferUnspecified, paNoFlag,
        PPaStreamCallback(@portAudioCallback), Fsynth);
end;
{$else}
begin
    Result := Pa_OpenDefaultStream(
        @Fstream,
        0,                              // no input channels
        2,                              // stereo output
        paInt16,                        // 16-bit signed samples
        44100,                          // sample rate
        paFramesPerBufferUnspecified,   // let PortAudio choose buffer size
        PaStreamCallback(@portAudioCallback),
        Fsynth                          // userData passed to callback
    );
end;
{$endif}

function TAudioOutput.latencyMs: Integer;
begin
    Result := Round(Pa_GetStreamInfo(Fstream)^.outputLatency * 1000);
end;

constructor TAudioOutput.Create(aSynth: TGnauralSynth);
var
    err: PaError;
    mask: TFPUExceptionMask;
begin
    inherited Create;
    Fsynth := aSynth;
    Fstream := nil;
    Finitialized := False;

    mask := enterSoundLibrary;
    try try
        requirePortAudio;

        err := Pa_Initialize();
        if err <> Ord(paNoError) then
            raise Exception.Create('ERROR: Pa_Initialize failed: ' + string(Pa_GetErrorText(err)));

        Finitialized := True;

        err := openStream;
        if err <> Ord(paNoError) then
            raise Exception.Create('ERROR: Pa_OpenDefaultStream failed: ' + string(Pa_GetErrorText(err)));
    except
        if Fstream <> nil then
        begin
            Pa_CloseStream(Fstream);
            Fstream := nil;
        end;
        if Finitialized then
        begin
            Pa_Terminate();
            Finitialized := False;
        end;
        Pa_Unload;
        raise;
    end;
    finally
        leaveSoundLibrary(mask);
    end;
end;

destructor TAudioOutput.Destroy;
var
    mask: TFPUExceptionMask;
begin
    stop;
    mask := enterSoundLibrary;
    try
        if Fstream <> nil then
        begin
            Pa_CloseStream(Fstream);
            Fstream := nil;
        end;
        if Finitialized then
        begin
            Pa_Terminate();
            Finitialized := False;
        end;
        Pa_Unload;
    finally
        leaveSoundLibrary(mask);
    end;
    inherited Destroy;
end;

procedure TAudioOutput.start;
var
    err: PaError;
    mask: TFPUExceptionMask;
begin
    mask := enterSoundLibrary;
    try
        err := Pa_StartStream(Fstream);
    finally
        leaveSoundLibrary(mask);
    end;
    if err <> Ord(paNoError) then
        raise Exception.Create('ERROR: Pa_StartStream failed: ' + string(Pa_GetErrorText(err)));
end;

procedure TAudioOutput.stop;
var
    err: PaError;
    mask: TFPUExceptionMask;
begin
    if Fstream <> nil then
    begin
        mask := enterSoundLibrary;
        try
            err := Pa_IsStreamActive(Fstream);
            if err = 1 then
                Pa_StopStream(Fstream);
        finally
            leaveSoundLibrary(mask);
        end;
    end;
end;

procedure TAudioOutput.waitUntilDone;
begin
    while not Fsynth.isCompleted do
        Sleep(100);
end;

end.
