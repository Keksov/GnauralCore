unit GnauralValidate;

{*******************************************************************************
* track-editor TE5.5 (owner 2026-07-31): «Добавь --validate-strict в gnaural».
*
* Gnaural READS files leniently on purpose: parseFloat turns a garbage attribute
* into 0.0, a negative duration is swallowed, and <entrycount> is ignored
* entirely. That leniency is why old presets still open, so the parser must keep
* it. This unit is the OTHER answer — an opt-in strict pass, used by the track
* editor's XML hatch before it accepts hand-written XML, and available to anything
* else that writes .gnaural.
*
* It deliberately does NOT load the schedule: no preparse generators are run (they
* spawn external processes), so the pass is a pure DOM walk and cheap enough to be
* called on every pause in typing.
*
* WHAT IS REPORTED, and WHAT IS NOT: an issue names the voice and the entry INDEX,
* never a line. The DOM reader does not carry line numbers, and the caller that
* cares about lines — the editor — has the text in front of it and maps index to
* line itself. So this unit decides WHAT is wrong; the editor decides WHERE to
* draw it.
*******************************************************************************}

{$mode objfpc}{$H+}

interface

uses
    SysUtils, Classes, DOM, XMLRead, LogCore;

{ Validate one .gnaural file. Returns the JSON report:
    {"ok":true,"issues":[]}
    {"ok":false,"issues":[{"voiceId":0,"entryIndex":3,"code":"attr-not-a-number",
                           "attr":"basefreq","value":"abc"}]}
  Raises on malformed XML — the caller reports that the way it always has (the
  reader's own message carries line and position). }
function validateGnauralFileToJson(const aFilePath: string): string;

implementation

uses
    Math, GnauralSchedule, GnauralNoiseVoice;

const
    { The value rules are the editor's own, applied to the same fields its point
      table applies them to (volumes clamp to 0..1 there, frequencies to >= 0). }
    VOLUME_MIN = 0.0;
    VOLUME_MAX = 1.0;

type
    TIssueList = class(TStringList)
    public
        procedure AddIssue(const aJson: string);
    end;

procedure TIssueList.AddIssue(const aJson: string);
begin
    Add(aJson);
end;

{*******************************************************************************
* getChildText — first child element with this name, as text ('' when absent)
*******************************************************************************}
function getChildText(aNode: TDOMNode; const aName: string): string;
var
    child: TDOMNode;
begin
    Result := '';
    if aNode = nil then
        Exit;

    child := aNode.FirstChild;
    while child <> nil do
    begin
        if (child.NodeType = ELEMENT_NODE) and (string(child.NodeName) = aName) then
        begin
            Result := Trim(UTF8Encode(child.TextContent));
            Exit;
        end;
        child := child.NextSibling;
    end;
end;

{*******************************************************************************
* findChildElement
*******************************************************************************}
function findChildElement(aNode: TDOMNode; const aName: string): TDOMNode;
var
    child: TDOMNode;
begin
    Result := nil;
    if aNode = nil then
        Exit;

    child := aNode.FirstChild;
    while child <> nil do
    begin
        if (child.NodeType = ELEMENT_NODE) and (string(child.NodeName) = aName) then
        begin
            Result := child;
            Exit;
        end;
        child := child.NextSibling;
    end;
end;

{*******************************************************************************
* issueJson — one issue object; empty extras are omitted
*******************************************************************************}
function issueJson(
    aVoiceId: Integer;
    aEntryIndex: Integer;
    const aCode: string;
    const aExtra: string): string;
begin
    Result :=
        '{"voiceId":' + IntToStr(aVoiceId) +
        ',"entryIndex":' + IntToStr(aEntryIndex) +
        ',"code":"' + jsonEscape(aCode) + '"';
    if aExtra <> '' then
        Result := Result + ',' + aExtra;
    Result := Result + '}';
end;

{*******************************************************************************
* checkEntryAttribute — presence, numeric form and range of one entry attribute
*
* A missing attribute is an issue of its own: Gnaural silently reads it as 0, which
* for a duration or a base frequency is not a value anybody meant to write.
*******************************************************************************}
procedure checkEntryAttribute(
    aIssues: TIssueList;
    aEntry: TDOMElement;
    aVoiceId: Integer;
    aEntryIndex: Integer;
    const aAttr: string;
    aMin: Double;
    aMax: Double;
    aHasMax: Boolean);
var
    raw: string;
    value: Double;
    fmt: TFormatSettings;
begin
    if not aEntry.hasAttribute(DOMString(aAttr)) then
    begin
        aIssues.AddIssue(issueJson(aVoiceId, aEntryIndex, 'attr-missing',
            '"attr":"' + jsonEscape(aAttr) + '"'));
        Exit;
    end;

    raw := Trim(string(aEntry.GetAttribute(DOMString(aAttr))));
    fmt := DefaultFormatSettings;
    fmt.DecimalSeparator := '.';
    fmt.ThousandSeparator := #0;

    if (raw = '') or (not TryStrToFloat(raw, value, fmt)) then
    begin
        aIssues.AddIssue(issueJson(aVoiceId, aEntryIndex, 'attr-not-a-number',
            '"attr":"' + jsonEscape(aAttr) + '","value":"' + jsonEscape(raw) + '"'));
        Exit;
    end;

    if value < aMin then
    begin
        aIssues.AddIssue(issueJson(aVoiceId, aEntryIndex, 'below-minimum',
            '"attr":"' + jsonEscape(aAttr) + '","value":"' + jsonEscape(raw) +
            '","min":' + FloatToStr(aMin, fmt)));
        Exit;
    end;

    if aHasMax and (value > aMax) then
        aIssues.AddIssue(issueJson(aVoiceId, aEntryIndex, 'above-maximum',
            '"attr":"' + jsonEscape(aAttr) + '","value":"' + jsonEscape(raw) +
            '","max":' + FloatToStr(aMax, fmt)));
end;

{*******************************************************************************
* checkVoiceTag (noise-voice NV-D8) — a voice property that takes one of a few named values. An absent tag
* is fine, the engine has a default for it; one that says anything else is not what anybody meant.
*******************************************************************************}
procedure checkVoiceTag(aIssues: TIssueList; aVoiceNode: TDOMNode; aVoiceId: Integer;
    const aTag: string; const aNames: array of string);
var
    text, name: string;
begin
    if findChildElement(aVoiceNode, aTag) = nil then
        Exit;
    text := getChildText(aVoiceNode, aTag);
    for name in aNames do
        if name = text then
            Exit;
    aIssues.AddIssue(issueJson(aVoiceId, -1, 'unknown-value',
        '"attr":"' + jsonEscape(aTag) + '","value":"' + jsonEscape(text) + '"'));
end;

{*******************************************************************************
* validateVoiceNode
*******************************************************************************}
procedure validateVoiceNode(aIssues: TIssueList; aVoiceNode: TDOMNode; aVoiceIndex: Integer;
    aCyclic: Boolean);
var
    voiceId, declared, actual: Integer;
    declaredText, entryType, lastDuration: string;
    entriesNode, en: TDOMNode;
    entry, lastEntry: TDOMElement;
    entryIndex: Integer;
    fmt: TFormatSettings;
    durationValue, voiceTotal: Double;
    voiceTooLongReported: Boolean;
    voiceType: Integer;
    rawDuration, actualJson: string;

    procedure checkOptional(const aAttr: string; aMin, aMax: Double);
    begin
        if entry.hasAttribute(DOMString(aAttr)) then
            checkEntryAttribute(aIssues, entry, voiceId, entryIndex, aAttr, aMin, aMax, True);
    end;

begin
    lastEntry := nil;
    voiceTotal := 0.0;
    voiceTooLongReported := False;
    fmt := DefaultFormatSettings;
    fmt.DecimalSeparator := '.';
    fmt.ThousandSeparator := #0;
    voiceId := StrToIntDef(getChildText(aVoiceNode, 'id'), aVoiceIndex);
    voiceType := StrToIntDef(getChildText(aVoiceNode, 'type'), 0);

    if voiceType = Ord(vtNoise) then
    begin
        checkVoiceTag(aIssues, aVoiceNode, voiceId, 'mindwave_noise_color', NOISE_COLOR_NAMES);
        checkVoiceTag(aIssues, aVoiceNode, voiceId, 'mindwave_noise_flow_kind', NOISE_FLOW_KIND_NAMES);
        checkVoiceTag(aIssues, aVoiceNode, voiceId, 'mindwave_noise_flow_ears', NOISE_FLOW_EARS_NAMES);
    end;

    entriesNode := findChildElement(aVoiceNode, 'entries');
    if entriesNode = nil then
    begin
        aIssues.AddIssue(issueJson(voiceId, -1, 'no-entries', ''));
        Exit;
    end;

    actual := 0;
    entryIndex := 0;
    en := entriesNode.FirstChild;
    while en <> nil do
    begin
        if (en.NodeType = ELEMENT_NODE) and (string(en.NodeName) = 'entry') then
        begin
            Inc(actual);
            entry := TDOMElement(en);
            lastEntry := entry;
            entryType := Trim(string(entry.GetAttribute('type')));

            // A generator ("preparse") or an external-input entry carries entirely
            // different attributes; its contents are the generator's business.
            if (CompareText(entryType, 'preparse') <> 0) and
               (CompareText(entryType, 'external') <> 0) then
            begin
                checkEntryAttribute(aIssues, entry, voiceId, entryIndex, 'duration', 0.0, 0.0, False);
                checkEntryAttribute(aIssues, entry, voiceId, entryIndex, 'basefreq', 0.0, 0.0, False);
                checkEntryAttribute(aIssues, entry, voiceId, entryIndex, 'beatfreq', 0.0, 0.0, False);
                checkEntryAttribute(aIssues, entry, voiceId, entryIndex, 'volume_left',
                    VOLUME_MIN, VOLUME_MAX, True);
                checkEntryAttribute(aIssues, entry, voiceId, entryIndex, 'volume_right',
                    VOLUME_MIN, VOLUME_MAX, True);
                // sam-voice SAM-D6, noise-voice NV-D8: these are read only at a voice of their type, and
                // an absent one is not an issue — the engine has a default for it (parseEntryValue).
                if voiceType = Ord(vtSam) then
                    checkOptional('mindwave_sam_depth', SAM_DEPTH_MIN, SAM_DEPTH_MAX)
                else if voiceType = Ord(vtNoise) then
                begin
                    checkOptional('mindwave_noise_flow', NOISE_FLOW_MIN, NOISE_FLOW_MAX);
                    checkOptional('mindwave_noise_flow_rate', NOISE_FLOW_RATE_MIN, NOISE_FLOW_RATE_MAX);
                    checkOptional('mindwave_noise_width', NOISE_WIDTH_MIN, NOISE_WIDTH_MAX);
                end;

                // point-time-bound PTB-D2 (F-0121): the voice's running length against the engine's
                // limit — the same constant calibrateVoice enforces (GnauralSchedule, PTB-D1). Reported
                // once, at the entry where the sum crosses it, so the editor can mark that line. A
                // value already reported above (not a number, negative) adds nothing here.
                rawDuration := Trim(string(entry.GetAttribute('duration')));
                if (not voiceTooLongReported) and TryStrToFloat(rawDuration, durationValue, fmt) and
                   (durationValue >= 0.0) then
                begin
                    voiceTotal := voiceTotal + durationValue;
                    if not (voiceTotal <= GNAURAL_MAX_VOICE_DURATION_SEC) then
                    begin
                        voiceTooLongReported := True;
                        if IsNan(voiceTotal) or IsInfinite(voiceTotal) then
                            actualJson := ''
                        else
                            actualJson := '"actual":' + FloatToStr(voiceTotal, fmt) + ',';
                        aIssues.AddIssue(issueJson(voiceId, entryIndex, 'voice-too-long',
                            '"attr":"duration","value":"' + jsonEscape(rawDuration) + '",' +
                            actualJson + '"max":' + FloatToStr(GNAURAL_MAX_VOICE_DURATION_SEC, fmt)));
                    end;
                end;
            end;

            Inc(entryIndex);
        end;
        en := en.NextSibling;
    end;

    // NP-D19 (new-project, владелец 2026-09-16): `no-entry` здесь БОЛЬШЕ НЕ ВЫДАЁТСЯ. Голос без
    // единого <entry> — законное состояние по NP-D7 (новый проект начинается именно с него, и
    // редактор умеет его показать), а движок с NP1.5 его просто молчит. Правило «пустой голос —
    // находка» было верно ровно до тех пор, пока пустой голос ронял рендер.
    //
    // `no-entries` выше (нет самого тега <entries>) остаётся: это НЕ пустой голос, а сломанная
    // разметка — редактор всегда пишет хотя бы <entries></entries>.

    // journal-first JF-D16: with the wrap off, the LAST entry is the terminal one — it exists to
    // carry the last point's values, and its own duration is time nobody plays. A non-zero one is
    // a flat tail the author almost certainly did not mean; under the wrap (the default) there is
    // no terminal entry at all, so the rule does not apply.
    if (not aCyclic) and (lastEntry <> nil) then
    begin
        lastDuration := Trim(string(lastEntry.GetAttribute('duration')));
        if TryStrToFloat(lastDuration, durationValue, fmt) and (durationValue <> 0.0) then
            aIssues.AddIssue(issueJson(voiceId, entryIndex - 1, 'noncyclic-tail-not-terminal',
                '"attr":"duration","value":"' + jsonEscape(lastDuration) + '"'));
    end;

    // The owner's headline rule: «entrycount должен соответствовать реальному числу
    // записей entry внутри entries». An ABSENT tag is fine — the editor generates it.
    declaredText := getChildText(aVoiceNode, 'entrycount');
    if declaredText <> '' then
    begin
        declared := StrToIntDef(declaredText, -1);
        if declared <> actual then
            aIssues.AddIssue(issueJson(voiceId, -1, 'entrycount-mismatch',
                '"declared":' + IntToStr(declared) + ',"actual":' + IntToStr(actual)));
    end;
end;

{*******************************************************************************
* validateGnauralFileToJson
*******************************************************************************}
function validateGnauralFileToJson(const aFilePath: string): string;
var
    doc: TXMLDocument;
    root, node: TDOMNode;
    issues: TIssueList;
    voiceIndex, i: Integer;
    body, cyclicText: string;
    cyclic: Boolean;
begin
    doc := nil;
    issues := TIssueList.Create;
    try
        ReadXMLFile(doc, aFilePath);
        root := doc.DocumentElement;
        voiceIndex := 0;
        cyclic := True; // JF-D16: absent tag = cyclic, the historical behaviour
        if root <> nil then
        begin
            // The flag governs a per-voice rule below, so it is read BEFORE the voices — the tag
            // may legally sit after them.
            cyclicText := Trim(getChildText(root, 'mindwave_cyclic'));
            if cyclicText <> '' then
            begin
                if (cyclicText <> '0') and (cyclicText <> '1') then
                    // A schedule-level issue: no voice, no entry.
                    issues.AddIssue(issueJson(-1, -1, 'cyclic-flag-invalid',
                        '"attr":"mindwave_cyclic","value":"' + jsonEscape(cyclicText) + '"'))
                else
                    cyclic := cyclicText <> '0';
            end;

            node := root.FirstChild;
            while node <> nil do
            begin
                if (node.NodeType = ELEMENT_NODE) and (string(node.NodeName) = 'voice') then
                begin
                    validateVoiceNode(issues, node, voiceIndex, cyclic);
                    Inc(voiceIndex);
                end;
                node := node.NextSibling;
            end;
        end;

        body := '';
        for i := 0 to issues.Count - 1 do
        begin
            if i > 0 then
                body := body + ',';
            body := body + issues[i];
        end;

        if issues.Count = 0 then
            Result := '{"ok":true,"issues":[]}'
        else
            Result := '{"ok":false,"issues":[' + body + ']}';
    finally
        FreeAndNil(doc);
        FreeAndNil(issues);
    end;
end;

end.
