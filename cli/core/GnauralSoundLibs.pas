unit GnauralSoundLibs;

{$mode objfpc}{$H+}

{ linux-macos LMX4.4 — где движок берёт PortAudio и libsndfile. Одно место на обе библиотеки и на все
  платформы; имена файлов — константы uos (libpa, libsf).

  Порядок: рядом с движком -> на macOS каталоги Homebrew -> системный поиск по голому имени.
    - Рядом с движком — явным путём: dlopen каталог программы не просматривает.
    - Каталоги Homebrew — тоже явно: dyld по голому имени туда не заглядывает.
    - Файл есть, но не грузится (чужая архитектура, нет зависимости) — пробуется следующее место, а
      причина остаётся в тексте отказа.

  Ограничение (LMX4.4): каталог движка — от ParamStr(0), а на macOS это сырой argv[0]. Хосты запускают
  движок абсолютным путём; при запуске по PATH каталог неизвестен, и место «рядом» пропускается. }

interface

{ Загрузить PortAudio; не вышло — исключение, где названы имя и все пройденные места. Счётчик ссылок
  ведёт uos: на каждый удачный вызов — свой Pa_Unload. }
procedure requirePortAudio;

{ То же для libsndfile, но один раз на процесс: её никто не выгружает, а исход запоминается. }
procedure requireSndfile;

implementation

uses
    SysUtils,
    dynlibs,
    uos_portaudio,
    uos_libsndfile;

type
    TLoadFunction = function(const aFileName: string): Boolean;

{$IFDEF DARWIN}
const
    { Homebrew: Apple Silicon, затем Intel. }
    SYSTEM_DIRS: array[0..1] of string = ('/opt/homebrew/lib/', '/usr/local/lib/');
{$ENDIF}

var
    sndfileChecked          : Boolean = False;
    sndfileFailure          : string = '';

function loadPortAudioFrom(const aFileName: string): Boolean;
begin
    Result := Pa_Load(aFileName);
end;

function loadSndfileFrom(const aFileName: string): Boolean;
begin
    Result := sf_Load(aFileName);
end;

{*******************************************************************************
* loadFromKnownPlaces — '' при удаче, иначе текст отказа: одна строка, он уходит и в протокол.
*******************************************************************************}
function loadFromKnownPlaces(aLoad: TLoadFunction; const aName: string): string;
var
    tried: string;
{$IFDEF DARWIN}
    i: Integer;
{$ENDIF}

    function loadFrom(const aFileName, aPlace: string): Boolean;
    var
        errorCode: Integer;
        reason: string;
    begin
        Result := aLoad(aFileName);
        if Result then
            Exit;
        errorCode := GetLastOSError;
        reason := Trim(string(GetLoadErrorStr));
        // Битый файл под Windows — ошибка 193, а её текст со вставкой «%1» RTL отдаёт пустым.
        if reason = '' then
            reason := 'error code ' + IntToStr(errorCode);
        tried := tried + '; ' + aPlace + ' - ' + reason;
    end;

    function loadFromDir(const aDir: string): Boolean;
    begin
        Result := False;
        if aDir = '' then
            Exit;
        if FileExists(aDir + aName) then
            Result := loadFrom(aDir + aName, aDir + aName)
        else
            tried := tried + '; ' + aDir + aName + ' - no such file';
    end;

begin
    Result := '';
    tried := '';
    if loadFromDir(ExtractFilePath(ParamStr(0))) then
        Exit;
{$IFDEF DARWIN}
    for i := Low(SYSTEM_DIRS) to High(SYSTEM_DIRS) do
        if loadFromDir(SYSTEM_DIRS[i]) then
            Exit;
{$ENDIF}
    if loadFrom(aName, 'system search') then
        Exit;
    Result := 'Failed to load ' + aName + tried;
end;

procedure requirePortAudio;
var
    failure: string;
begin
    if Pa_IsLoaded then
    begin
        Pa_Load(libpa);     // уже загружена: только счётчик ссылок
        Exit;
    end;
    failure := loadFromKnownPlaces(@loadPortAudioFrom, libpa);
    if failure <> '' then
        raise Exception.Create('ERROR: ' + failure);
end;

procedure requireSndfile;
begin
    if not sndfileChecked then
    begin
        sndfileFailure := loadFromKnownPlaces(@loadSndfileFrom, libsf);
        sndfileChecked := True;
    end;
    if sndfileFailure <> '' then
        raise Exception.Create(sndfileFailure);
end;

end.
