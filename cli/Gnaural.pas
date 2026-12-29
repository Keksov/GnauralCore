program Gnaural;

{$mode objfpc}{$H+}

uses
    // ESR-D6 (план engine-stdin-reader): под Unix менеджер потоков RTL надо подключить ПЕРВЫМ
    // юнитом программы, иначе TThread/TCriticalSection/TEvent там не работают. Под -Twin64 эта
    // строка не компилируется никогда — сборка одна и она не меняется. Это дверь, а не обещание:
    // движок читает stdin потоком-читателем на голом RTL (ESR-D1), и когда дойдёт дело до сборки
    // под Unix, здесь не придётся вспоминать, чего не хватает.
    // cwstring — там же: без него RTL под Unix не переводит не-ASCII между string и UnicodeString (замерено на
    // macOS: 8 знаков вместо 4), и кириллица из XML расписания портится.
    {$IFDEF UNIX}
    cthreads,
    cwstring,
    {$ENDIF}
    SysUtils,
    GnauralSchedule in 'core\GnauralSchedule.pas',
    GnauralNoiseVoice in 'core\GnauralNoiseVoice.pas',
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
    // F-0062 / QA-I65 (2026-09-08): вторая половина того же обещания — ПУТИ тоже UTF-8.
    // SetMultiByteConversionCodePage меняет только DefaultSystemCodePage; результаты RTL,
    // возвращающие имена файлов (ExpandFileName -> FExpand, GetDir, FindFirst/FindNext.Name,
    // ExtractShortPathName), кодируются в DefaultRTLFileSystemCodePage, а его syswin.inc ставит
    // равным GetACP — на этой машине 1251 (измерено пробой). Байты 1251 дальше попадают в строку,
    // помеченную CP_UTF8 (jsonEscape склеивает посимвольно и метит результат CP_ACP=65001), и
    // «C:\…\проверка\круг.gnaural» уезжал в stdout как EF BF BD… — тот самый «???????» в
    // loaded.file. Кириллица в 1251 представима, поэтому терялась она не при конверсии, а при
    // подмене метки; символ вне ACP пропал бы вовсе. Ставим RTL-кодовую страницу тем же UTF-8:
    // DefaultFileSystemCodePage (обратное направление, Ansi->Wide для самих вызовов WinAPI) уже
    // CP_UTF8, так что после этой строки обе границы согласованы, и ExpandFileName возвращает
    // ровно те байты, которые пришли.
    SetMultiByteRTLFileSystemCodePage(CP_UTF8);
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
