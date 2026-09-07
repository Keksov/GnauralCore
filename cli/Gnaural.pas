program Gnaural;

{$mode objfpc}{$H+}

uses
    // ESR-D6 (план engine-stdin-reader): под Unix менеджер потоков RTL надо подключить ПЕРВЫМ
    // юнитом программы, иначе TThread/TCriticalSection/TEvent там не работают. Под -Twin64 эта
    // строка не компилируется никогда — сборка одна и она не меняется. Это дверь, а не обещание:
    // движок читает stdin потоком-читателем на голом RTL (ESR-D1), и когда дойдёт дело до сборки
    // под Unix, здесь не придётся вспоминать, чего не хватает.
    {$IFDEF UNIX}
    cthreads,
    {$ENDIF}
    SysUtils,
    GnauralSchedule in 'core\GnauralSchedule.pas',
    GnauralVoiceSynth in 'core\GnauralVoiceSynth.pas',
    GnauralWavReader in 'core\GnauralWavReader.pas',
    GnauralSynth in 'core\GnauralSynth.pas',
    GnauralAudioOutput in 'core\GnauralAudioOutput.pas',
    GnauralWavWriter in 'core\GnauralWavWriter.pas',
    GnauralValidate in 'core\GnauralValidate.pas',
    GnauralApp in 'core\GnauralApp.pas';

var
    app: TGnauralApp;
begin
    // journal-first JF6.4 (2026-08-04): every string this program handles is UTF-8, and it must say
    // so. Without this, `UTF8Encode(node.TextContent)` assigned into a plain AnsiString is CONVERTED
    // to the machine's ANSI codepage — so a Cyrillic <title>/<schedule_description>/voice name came
    // out of --dump-schedule as mojibake (measured: «проверка кириллицы» -> «РїСЂРѕРІ…»), and
    // anything outside that codepage was lost outright. It went unnoticed because the editor only
    // ever touched POINTS; the «Свойства расписания» dialog makes the text editable, so the round
    // trip has to be exact. SetTextCodePage pins the same for stdout/stderr, whether the handle is a
    // console or (as under the server) a pipe.
    SetMultiByteConversionCodePage(CP_UTF8);
    SetTextCodePage(Output, CP_UTF8);
    SetTextCodePage(ErrOutput, CP_UTF8);

    app := nil;
    try
        ExitCode := 0;
        try
            app := TGnauralApp.Create;
            ExitCode := app.run;
        except
            on E: Exception do
            begin
                ExitCode := 255;
                WriteLn(ErrOutput, 'Error: ', E.ClassName, ': ', E.Message);
            end;
        end;
    finally
        FreeAndNil(app);
    end;
end.
