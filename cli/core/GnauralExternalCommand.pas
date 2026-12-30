unit GnauralExternalCommand;

{
  Запуск программы-генератора и сбор её вывода (linux-macos LMX4.2, решение GPR-D1). Стенд —
  server/gnaural-external-command.test.ts, он же обязан проходить на Linux и macOS.

  ПУТИ И АРГУМЕНТЫ — UTF-8 (F-0062, QA-I65). Весь движок работает в UTF-8 (Gnaural.pas), а ANSI-вариант WinAPI
  прочёл бы эти байты кодовой страницей системы, и генератор в каталоге с кириллицей не запустился бы. TProcess
  зовёт CreateProcessW и переводит строку по её метке; под unix байты уходят в execv как есть.

  ЧЕГО TProcess НЕ ДЕЛАЕТ САМ, а здесь без этого нельзя:
    * цитирование под Windows — у RTL оно слабее (кавычки только вокруг пробела), поэтому
      SkipCommandLineQuotes и свой quoteWindowsArgument;
    * приоритет под Windows — TProcess всегда называет класс явно, и генератор фонового рендера (сервер держит
      его в IDLE) стал бы обычным процессом. Называем тот класс, который ребёнок получил бы по умолчанию;
    * пустой аргумент под unix — RTL кладёт вместо него nil, а nil — конец argv: пропали бы и все следующие.
      Поэтому execv зовём сами, из OnForkEvent;
    * пустой stdin под unix — iotNull открывает /dev/null с исключительным замком (FileOpen без fmShareNoLocking), и
      второй движок, запускающий генератор в тот же миг, получает отказ. Открываем сами, без замка;
    * отказ запуска под unix — родитель о нём не узнаёт, он видит код 127. Причину пишет в stderr сам ребёнок;
    * смерть от сигнала под unix — ExitCode отвечает нулём, то есть «успех».
}

{$mode objfpc}{$H+}

interface

uses
    SysUtils;

{ Код выхода программы. Не запустилась под Windows, убита сигналом или не уложилась в aTimeoutMs — исключение.
  Срок — на умных часах (PatientDeadline.pas): генератор, стоящий в очереди к процессору, не гасится. }
function runExternalCommand(
    const aExecutable: string;
    const aArguments: TStringArray;
    aTimeoutMs: LongWord;
    out aStdoutText: string;
    out aStderrText: string): Integer;

implementation

uses
    {$IFDEF WINDOWS}
    Windows,
    {$ENDIF}
    {$IFDEF UNIX}
    BaseUnix,
    {$ENDIF}
    Classes,
    Pipes,
    Process,
    PatientDeadline;

const
    START_FAILED = 'Failed to start preparse generator process: %s (error code %d)';
    WAIT_STEP_MS = 10;
    { У TProcess по умолчанию 1 КБ: ребёнок вставал бы на каждом килобайте до следующего обхода. Под unix не
      действует, размер трубы там назначает система. }
    PIPE_BUFFER_BYTES = 65536;

{$IFDEF WINDOWS}
{*******************************************************************************
* quoteWindowsArgument
*   Аргумент для командной строки по правилам разбора MSVC: кавычки, пустой
*   аргумент, «\» перед кавычкой и в конце.
*******************************************************************************}
function quoteWindowsArgument(const aValue: string): string;
var
    i: Integer;
    ch: Char;
    slashCount: Integer;
begin
    if (aValue <> '') and (Pos(' ', aValue) = 0) and (Pos(#9, aValue) = 0) and (Pos('"', aValue) = 0) then
        Exit(aValue);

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
            Result := Result + StringOfChar('\', slashCount * 2 + 1)
        else
            Result := Result + StringOfChar('\', slashCount);
        slashCount := 0;
        Result := Result + ch;
    end;
    Result := Result + StringOfChar('\', slashCount * 2) + '"';
end;

{*******************************************************************************
* inheritedPriority
*   Класс, который CreateProcess дал бы ребёнку, не назови мы его: IDLE и
*   BELOW_NORMAL наследуются, остальное — NORMAL.
*******************************************************************************}
function inheritedPriority: TProcessPriority;
begin
    case GetPriorityClass(GetCurrentProcess) of
        IDLE_PRIORITY_CLASS:
            Result := ppIdle;
        BELOW_NORMAL_PRIORITY_CLASS:
            Result := ppBelowNormal;
    else
        Result := ppNormal;
    end;
end;
{$ENDIF}

{$IFDEF UNIX}
type
    {***************************************************************************
    * TChildExec
    *   execv со своим argv. execInChild идёт в ребёнке между fork и exec: другие
    *   потоки движка туда не попали, и замок кучи, взятый одним из них, там не
    *   откроет никто. Поэтому память он не выделяет — всё готово заранее.
    ***************************************************************************}
    TChildExec = class
private
    Fargv                   : array of PAnsiChar;
    Farguments              : TStringArray;
    Fexecutable             : string;
    FfailurePrefix          : string;

public
    constructor Create(const aExecutable: string; const aArguments: TStringArray);
    procedure   execInChild(aSender: TObject);
    end;

constructor TChildExec.Create(const aExecutable: string; const aArguments: TStringArray);
var
    i: Integer;
    failure: string;
begin
    inherited Create;
    Fexecutable := aExecutable;
    Farguments := aArguments;
    { Тот же START_FAILED, но номер ошибки ребёнок допишет сам. }
    failure := Format(START_FAILED, [aExecutable, 0]);
    FfailurePrefix := Copy(failure, 1, Length(failure) - Length('0)'));
    SetLength(Fargv, Length(Farguments) + 2);
    Fargv[0] := PAnsiChar(Fexecutable);
    { PAnsiChar пустой строки — указатель на #0, а не nil. }
    for i := 0 to High(Farguments) do
        Fargv[i + 1] := PAnsiChar(Farguments[i]);
    Fargv[High(Fargv)] := nil;
end;

procedure TChildExec.execInChild(aSender: TObject);
var
    tail: ShortString;
begin
    FpExecv(Fargv[0], PPAnsiChar(@Fargv[0]));
    Str(fpgeterrno, tail);
    tail := tail + ')';
    FpWrite(StdErrorHandle, PAnsiChar(FfailurePrefix), Length(FfailurePrefix));
    FpWrite(StdErrorHandle, @tail[1], Length(tail));
    FpExit(127);
end;
{$ENDIF}

{*******************************************************************************
* drainPipe
*   Всё, что уже лежит в трубе. Не ждёт: Read при пустой трубе встал бы.
*******************************************************************************}
procedure drainPipe(aPipe: TInputPipeStream; aTarget: TStream);
var
    count: LongInt;
    available: LongWord;
    buffer: array[0..4095] of Byte;
begin
    repeat
        available := aPipe.NumBytesAvailable;
        if available = 0 then
            Exit;
        if available > SizeOf(buffer) then
            available := SizeOf(buffer);
        count := aPipe.Read(buffer, available);
        if count <= 0 then
            Exit;
        aTarget.WriteBuffer(buffer, count);
    until False;
end;

{*******************************************************************************
* runExternalCommand
*******************************************************************************}
function runExternalCommand(
    const aExecutable: string;
    const aArguments: TStringArray;
    aTimeoutMs: LongWord;
    out aStdoutText: string;
    out aStderrText: string): Integer;
var
    {$IFDEF WINDOWS}
    argument: string;
    {$ENDIF}
    child: TProcess;
    {$IFDEF UNIX}
    childExec: TChildExec;
    {$ENDIF}
    deadline: TPatientDeadline;
    stdoutStream: TStringStream;
    stderrStream: TStringStream;
begin
    aStdoutText := '';
    aStderrText := '';

    {$IFDEF UNIX}
    childExec := nil;
    {$ENDIF}
    deadline := nil;
    stdoutStream := nil;
    stderrStream := nil;
    child := TProcess.Create(nil);
    try
        stdoutStream := TStringStream.Create('');
        stderrStream := TStringStream.Create('');

        child.Options := [poUsePipes, poNoConsole];
        child.ShowWindow := swoHide;
        child.PipeBufferSize := PIPE_BUFFER_BYTES;
        { stdin генератора пуст: по нашему идут команды движка, а живая труба держала бы читающего её до срока.
          Строка обязана стоять после Options — poUsePipes назначает трубу всем трём. }
        {$IFDEF UNIX}
        child.InputDescriptor.CustomHandle := FpOpen('/dev/null', O_RDONLY);
        child.InputDescriptor.IOType := iotHandle;
        {$ELSE}
        child.InputDescriptor.IOType := iotNull;
        {$ENDIF}

        {$IFDEF WINDOWS}
        child.Priority := inheritedPriority;
        child.SkipCommandLineQuotes := True;
        child.Executable := quoteWindowsArgument(aExecutable);
        for argument in aArguments do
            child.Parameters.Add(quoteWindowsArgument(argument));
        {$ENDIF}
        {$IFDEF UNIX}
        childExec := TChildExec.Create(aExecutable, aArguments);
        child.Executable := aExecutable;
        child.OnForkEvent := @childExec.execInChild;
        {$ENDIF}

        try
            child.Execute;
        except
            on E: EProcess do
                raise Exception.CreateFmt(START_FAILED, [aExecutable, GetLastOSError]);
        end;

        deadline := TPatientDeadline.Create(aTimeoutMs, child.ProcessID);
        { Обе трубы — на каждом шаге: полная любая останавливает генератор. }
        repeat
            drainPipe(child.Output, stdoutStream);
            drainPipe(child.Stderr, stderrStream);
            if child.WaitOnExit(WAIT_STEP_MS) then
                Break;
            if deadline.Expired then
            begin
                child.Terminate(1);
                raise Exception.CreateFmt(
                    'Preparse generator timed out after %d seconds: %s',
                    [aTimeoutMs div 1000, aExecutable]);
            end;
        until False;
        drainPipe(child.Output, stdoutStream);
        drainPipe(child.Stderr, stderrStream);

        {$IFDEF UNIX}
        if not wifexited(child.ExitStatus) then
            raise Exception.CreateFmt(
                'Preparse generator was killed by signal %d: %s',
                [wtermsig(child.ExitStatus), aExecutable]);
        {$ENDIF}

        aStdoutText := stdoutStream.DataString;
        aStderrText := stderrStream.DataString;
        Result := child.ExitCode;
    finally
        FreeAndNil(deadline);
        FreeAndNil(child);
        {$IFDEF UNIX}
        FreeAndNil(childExec);
        {$ENDIF}
        FreeAndNil(stdoutStream);
        FreeAndNil(stderrStream);
    end;
end;

end.
