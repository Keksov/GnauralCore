unit GnauralPulse;

{
  score-levels-wait SLW1.3 (SLW-D7, F-0144): the pulse of a render to a file, and the one writer of
  stdout.

  Why: a 4-hour schedule renders for minutes, and the server could not tell a slow render from a
  hung one. A process that renders to a file (-o, full or --range) now says once a second what it is
  doing:

    Pulse: stage=<load|generator|synth> done=<frames> total=<frames> serial=<n> what=<text>

  and, once, on success, right before its final lines (Range: / Render stats / Done.):

    Pulse: stage=end done=<frames> total=<frames> serial=<n> what=-

    stage   load — reading the schedule and its PCM clips; generator — a preparse generator runs
            (it has its own 30 s limit, so the server does not judge it); synth — synthesis and
            writing; end — the render is written (the closing line, not a periodic one).
    done    frames written to the output so far.
    total   frames the writer WILL write (the tail of silence, --fallback-duration, <loops>, the
            --range window); -1 while it is not known yet (during load).
    serial  units of work finished since the process started: a segment of the render by time (or a
            voice x block of --range), a chunk of the sequential one, a parsed voice, a loaded clip, a portion of a
            decoded clip, a stretch of the phase seed of --range. Monotonic within the process.
            The server judges a render by how long serial stands still, not by how fast it moves.
    what    what the engine is busy with now: the clip being loaded, the generator, or the PCM voice
            the worker with the OLDEST unfinished unit reads (each worker publishes its unit, the
            moment it took it and the voice), or that unit's segment. Never empty; to the end of the line, so it may hold spaces.

  The first line is printed synchronously by pulseStart, before the schedule is even read
  (stage=load, serial=0); the next ones by a thread of its own at start + n x 1 s, so their number is
  floor(time / 1 s) + 1 whatever the work does. pulseStop joins the thread on every exit (success,
  an error, a --range refusal with code 2, an exception), so nothing follows the final lines.

  The one writer: FPC's Output is a thread variable — every thread has its own buffer, and a buffer
  is not flushed into a pipe by itself. Two threads writing lines through their own Output would
  interleave mid-line whenever one buffer filled up. So every stdout line of a render to a file goes
  through stdoutLine: under one lock, whole, straight to the process's stdout handle, as UTF-8 (the
  pulse thread's Output has no code page set, the main thread's has UTF-8 — writing bytes makes them
  the same). Whatever the calling thread still had buffered in its Output is flushed first, so the
  order of lines is the order of calls. The live engine (--server) and --convert-audio print no
  pulse (SLW-D12); the tick calls on their paths cost an interlocked add and print nothing.

  This unit is the low level on purpose: GnauralSynth prints its "PCM mapped" lines during the load,
  when the pulse is already running, and GnauralApp prints the rest.
}

{$mode objfpc}{$H+}

interface

type
    TPulseStage = (psLoad, psGenerator, psSynth);

const
    { One line a second: the owner's choice of how often progress shows (SLW-D6, P = 1 s); the
      server's stall rule counts in these lines (SLW-D9). }
    PULSE_PERIOD_MS = 1000;

{ The one writer of stdout (see the unit comment). Safe from any thread. }
procedure stdoutLine(const aLine: string);

{ Starts the pulse: resets the state, prints the first line (stage=load, serial=0, what=aWhat)
  synchronously and starts the thread. A second call while running does nothing. }
procedure pulseStart(const aWhat: string);

{ Stops the pulse and joins its thread; idempotent. aFinal — print the closing stage=end line (only
  on success: it says the render is written). }
procedure pulseStop(aFinal: Boolean);

procedure pulseStage(aStage: TPulseStage; const aWhat: string);
procedure pulseWhat(const aWhat: string);
procedure pulseTick;
procedure pulseSetTotal(aFrames: Int64);
procedure pulseAddDone(aFrames: Int64);

{ The parallel renderer: names of the voices (index -> text) and one slot per worker. }
procedure pulseSetVoiceNames(const aNames: array of string);
procedure pulseSlotsReset(aCount: Integer);
procedure pulseSlotBegin(aSlot, aVoice: Integer);
{ The render by time (GRS-D11, plan gnaural-render-speed): a worker's unit is a segment with all voices. The
  pulse names the PCM voice whose samples the worker read last — only a file can hold it up — or, before
  any, the segment. pulseSlotVoice is the cell the worker writes that voice's index to: a plain store
  on every sample, so no call. }
procedure pulseSegmentBegin(aSlot: Integer; aFrame: Int64);
function  pulseSlotVoice(aSlot: Integer): PLongInt;
procedure pulseSlotEnd(aSlot: Integer);

implementation

uses
    SysUtils, Classes, SyncObjs;

const
    PULSE_MAX_SLOTS = 1024;
    SLOT_IDLE = -1;
    SLOT_NO_VOICE = -2;         // busy, no PCM voice read yet
    STAGE_NAMES: array[TPulseStage] of string = ('load', 'generator', 'synth');

type
    { One worker's cell. A worker writes voice on every sample of a PCM voice, so the cells must not share a
      cache line: side by side they made fifteen workers spend nearly twice the CPU time. }
    TPulseSlot = record
        voice               : LongInt;
        start               : Int64;
        frame               : Int64;
        padding             : array[0..103] of Byte;    // up to two lines: the CPU fetches them in pairs
    end;

    TPulseThread = class(TThread)
    private
        FstopEvent  : TEvent;
    protected
        procedure   Execute; override;
    public
        constructor Create;
        destructor  Destroy; override;
        procedure   stopAndWait;
    end;

var
    GoutLock        : TCriticalSection;
    GstateLock      : TCriticalSection;
    Gthread         : TPulseThread = nil;
    GstartTick      : QWord = 0;
    Gstage          : LongInt = Ord(psLoad);
    Gdone           : Int64 = 0;
    Gtotal          : Int64 = -1;
    Gserial         : Int64 = 0;
    Gwhat           : string = '';
    GvoiceNames     : array of string;
    GslotCount      : LongInt = 0;
    Gslots          : array[0..PULSE_MAX_SLOTS - 1] of TPulseSlot;
    GslotNowhere    : LongInt = SLOT_IDLE;          // the cell of a worker beyond PULSE_MAX_SLOTS

{*******************************************************************************
* stdoutLine
*******************************************************************************}
procedure stdoutLine(const aLine: string);
var
    bytes: UTF8String;
    p, left, wrote: LongInt;
begin
    bytes := UTF8String(aLine) + LineEnding;
    GoutLock.Enter;
    try
        // This thread's own buffered output goes first: the order of lines is the order of calls.
        if TextRec(Output).Mode = fmOutput then
            Flush(Output);
        p := 1;
        left := Length(bytes);
        while left > 0 do
        begin
            wrote := FileWrite(StdOutputHandle, bytes[p], left);
            if wrote <= 0 then
                Break;      // the reader is gone: nothing else to do with the line
            Inc(p, wrote);
            Dec(left, wrote);
        end;
    finally
        GoutLock.Leave;
    end;
end;

{*******************************************************************************
* oneLine — what= runs to the end of the line, so it must not hold a line break.
*******************************************************************************}
function oneLine(const aText: string): string;
var
    i: Integer;
begin
    Result := aText;
    for i := 1 to Length(Result) do
        if (Result[i] = #10) or (Result[i] = #13) then
            Result[i] := ' ';
    if Trim(Result) = '' then
        Result := '-';
end;

{*******************************************************************************
* formatPulse — one line from the current state. The oldest busy slot of the parallel renderer wins
* over the general subject: it is the unit a stall would be waiting on.
*******************************************************************************}
function formatPulse(const aStageName: string): string;
var
    i, oldest, count: LongInt;
    v: LongInt;
    t, tOldest, frame: Int64;
    what: string;
begin
    oldest := SLOT_IDLE;
    frame := 0;
    tOldest := High(Int64);
    count := GslotCount;
    for i := 0 to count - 1 do
    begin
        v := Gslots[i].voice;
        if v = SLOT_IDLE then
            Continue;
        t := Gslots[i].start;
        if t < tOldest then
        begin
            tOldest := t;
            oldest := v;
            frame := Gslots[i].frame;
        end;
    end;
    GstateLock.Enter;
    try
        if oldest >= 0 then
        begin
            if oldest <= High(GvoiceNames) then
                what := GvoiceNames[oldest]
            else
                what := 'voice #' + IntToStr(oldest);
        end
        else if oldest = SLOT_NO_VOICE then
            what := 'mix block at frame ' + IntToStr(frame)
        else
            what := Gwhat;
    finally
        GstateLock.Leave;
    end;
    Result := 'Pulse: stage=' + aStageName +
              ' done=' + IntToStr(Gdone) +
              ' total=' + IntToStr(Gtotal) +
              ' serial=' + IntToStr(Gserial) +
              ' what=' + oneLine(what);
end;

function currentStageName: string;
var
    s: LongInt;
begin
    s := Gstage;
    if (s < Ord(Low(TPulseStage))) or (s > Ord(High(TPulseStage))) then
        s := Ord(psLoad);
    Result := STAGE_NAMES[TPulseStage(s)];
end;

{ TPulseThread }

constructor TPulseThread.Create;
begin
    FstopEvent := TEvent.Create(nil, True, False, '');
    inherited Create(False);
    // It sleeps nearly all the time; when it wakes, it must not queue behind the render's workers —
    // a line that comes late reads as a stall to the server.
    Priority := tpHigher;
end;

destructor TPulseThread.Destroy;
begin
    inherited Destroy;
    FstopEvent.Free;
end;

procedure TPulseThread.Execute;
var
    n: Int64;
    due, nowTick: QWord;
    wait: Int64;
begin
    n := 1;
    while True do
    begin
        due := GstartTick + QWord(n * PULSE_PERIOD_MS);
        nowTick := GetTickCount64;
        if due > nowTick then
            wait := Int64(due - nowTick)
        else
            wait := 0;
        if FstopEvent.WaitFor(Cardinal(wait)) <> wrTimeout then
            Break;
        stdoutLine(formatPulse(currentStageName));
        Inc(n);
    end;
end;

procedure TPulseThread.stopAndWait;
begin
    FstopEvent.SetEvent;
    WaitFor;
end;

{*******************************************************************************
* pulseStart / pulseStop
*******************************************************************************}
procedure pulseStart(const aWhat: string);
begin
    if Gthread <> nil then
        Exit;
    Gstage := Ord(psLoad);
    Gdone := 0;
    Gtotal := -1;
    Gserial := 0;
    pulseSlotsReset(0);
    GstateLock.Enter;
    try
        Gwhat := aWhat;
        SetLength(GvoiceNames, 0);
    finally
        GstateLock.Leave;
    end;
    GstartTick := GetTickCount64;
    stdoutLine(formatPulse(currentStageName));
    Gthread := TPulseThread.Create;
end;

procedure pulseStop(aFinal: Boolean);
begin
    if Gthread = nil then
        Exit;
    Gthread.stopAndWait;
    FreeAndNil(Gthread);
    pulseSlotsReset(0);
    if aFinal then
    begin
        GstateLock.Enter;
        try
            Gwhat := '-';
        finally
            GstateLock.Leave;
        end;
        stdoutLine(formatPulse('end'));
    end;
end;

{*******************************************************************************
* state
*******************************************************************************}
procedure pulseStage(aStage: TPulseStage; const aWhat: string);
begin
    pulseWhat(aWhat);
    Gstage := Ord(aStage);
end;

procedure pulseWhat(const aWhat: string);
begin
    GstateLock.Enter;
    try
        Gwhat := aWhat;
    finally
        GstateLock.Leave;
    end;
end;

procedure pulseTick;
begin
    InterLockedIncrement64(Gserial);
end;

procedure pulseSetTotal(aFrames: Int64);
begin
    Gtotal := aFrames;
end;

procedure pulseAddDone(aFrames: Int64);
begin
    // One writer at a time (the thread that writes the file); the pulse thread only reads.
    Gdone := Gdone + aFrames;
end;

procedure pulseSetVoiceNames(const aNames: array of string);
var
    i: Integer;
begin
    GstateLock.Enter;
    try
        SetLength(GvoiceNames, Length(aNames));
        for i := 0 to High(aNames) do
            GvoiceNames[i] := aNames[i];
    finally
        GstateLock.Leave;
    end;
end;

procedure pulseSlotsReset(aCount: Integer);
var
    i: Integer;
begin
    GslotCount := 0;
    for i := 0 to PULSE_MAX_SLOTS - 1 do
    begin
        Gslots[i].voice := SLOT_IDLE;
        Gslots[i].start := 0;
    end;
    if aCount > PULSE_MAX_SLOTS then
        aCount := PULSE_MAX_SLOTS;
    if aCount < 0 then
        aCount := 0;
    GslotCount := aCount;
end;

procedure pulseSlotBegin(aSlot, aVoice: Integer);
begin
    if (aSlot < 0) or (aSlot >= PULSE_MAX_SLOTS) then
        Exit;
    Gslots[aSlot].start := Int64(GetTickCount64);
    Gslots[aSlot].voice := aVoice;
end;

procedure pulseSegmentBegin(aSlot: Integer; aFrame: Int64);
begin
    if (aSlot < 0) or (aSlot >= PULSE_MAX_SLOTS) then
        Exit;
    Gslots[aSlot].start := Int64(GetTickCount64);
    Gslots[aSlot].frame := aFrame;
    Gslots[aSlot].voice := SLOT_NO_VOICE;
end;

function pulseSlotVoice(aSlot: Integer): PLongInt;
begin
    if (aSlot >= 0) and (aSlot < PULSE_MAX_SLOTS) then
        Result := @Gslots[aSlot].voice
    else
        Result := @GslotNowhere;
end;

procedure pulseSlotEnd(aSlot: Integer);
begin
    if (aSlot >= 0) and (aSlot < PULSE_MAX_SLOTS) then
        Gslots[aSlot].voice := SLOT_IDLE;
    InterLockedIncrement64(Gserial);
end;

initialization
    GoutLock := TCriticalSection.Create;
    GstateLock := TCriticalSection.Create;
    pulseSlotsReset(0);

finalization
    pulseStop(False);
    FreeAndNil(GstateLock);
    FreeAndNil(GoutLock);

end.
