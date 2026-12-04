"""Extract renderable binding evidence from a fixed Show Tools MusicXML checkout."""
import json
from pathlib import Path
import re
import subprocess
import sys
import xml.etree.ElementTree as ET

checkout = Path(sys.argv[1])
revision = subprocess.check_output(
    ["git", "-C", str(checkout), "rev-parse", "HEAD"], text=True
).strip()
songs = {}
for file in sorted((checkout / "songs").glob("*.musicxml")):
    fields = {field.attrib["name"]: field.text for field in
              ET.parse(file).findall(".//miscellaneous-field")}
    source = json.loads(fields["show-tools:source"])
    mapping = json.loads(fields["show-tools:mapping"])
    performance = json.loads(fields["show-tools:performance"])
    values = source["values"]
    if not source["range"].startswith("A1:") or mapping["sheetId"] != source["sheetId"]:
        raise ValueError(f"Unexpected source anchor in {file}")
    row_labels = [values_row[0].strip() if values_row and values_row[0] else ""
                  for values_row in values]

    defaults = {}
    for button in mapping.get("controls", []):
        defaults[button["buttonId"]] = {
            "cueRow": button["cueRow"],
            "arrangementRow": button["arrangementRow"],
            "evidence": f"MusicXML mapping {button['voiceId']}",
        }
    named = {}
    for binding in mapping.get("sourceBindings", []):
        match = re.fullmatch(r"A([1-9]\d*)", binding.get("sourceCell", ""))
        if match:
            row = int(match[1])
            base = defaults.get(binding["buttonId"])
            if base and "AF - " + row_labels[row - 1] == row_labels[base["arrangementRow"] - 1]:
                row = base["arrangementRow"]
            named.setdefault(binding["buttonId"], {})[binding["sourceName"]] = row
    rotation = mapping.get("rotationRule")
    if rotation:
        part = next((part for part in performance["parts"]
                     if part["id"] == rotation["voiceId"]), None)
        if part:
            match = re.fullmatch(r"A([1-9]\d*)", part["source"]["a1"])
            if match:
                defaults["Knob"] = {
                    "cueRow": rotation["row"],
                    "arrangementRow": int(match[1]),
                    "evidence": f"MusicXML rotation rule {rotation['voiceId']}",
                }
    for row, label in enumerate(row_labels, 1):
        if label != "Phone":
            continue
        note = source.get("notes", {}).get(f"A{row}", "").strip()
        matching_rows = [position for position, text in enumerate(row_labels, 1)
                         if text == note and text.startswith("AF - ")]
        if len(matching_rows) == 1:
            defaults[label] = {
                "cueRow": row, "arrangementRow": matching_rows[0],
                "evidence": f"canonical source note A{row}",
            }
    tuned = {}
    banks = performance.get("noteBanks", [])
    chart_columns = performance["chartBinding"]["columns"]
    for capture_bank in (bank for bank in banks if bank.get("capture")):
        profile = capture_bank["capture"]["profile"]
        capture_part = next((part for part in performance["parts"]
                             if part["profile"] == profile), None)
        target = re.fullmatch(r"A([1-9]\d*)", capture_part["source"]["a1"]) if capture_part else None
        if not target:
            continue
        capture_slots = capture_bank["capture"]["slots"]
        target_row = int(target[1])
        for bank in banks:
            for note in bank["notes"]:
                if note["slot"] not in capture_slots:
                    continue
                chart_column = chart_columns[note["at"]["bar"] - 1]
                by_column = tuned.setdefault(bank["buttonId"], {})
                by_column.setdefault(str(chart_column), []).append({
                    "row": target_row, "beat": note["at"]["beat"],
                })
    rotation_cells = {}
    compiled_rotation = performance.get("rotation")
    if compiled_rotation:
        knob_row = row_labels.index("Knob") + 1 if "Knob" in row_labels else None
        target = next((part for part in performance["parts"]
                       if part["id"] == compiled_rotation["voiceId"]), None)
        if knob_row and target:
            target_row = int(target["source"]["a1"][1:])
            for window in compiled_rotation.get("windows", []):
                for index, source_cell in enumerate(window["sources"]):
                    column = re.fullmatch(r"([A-Z]+)[1-9]\d*", source_cell["a1"])[1]
                    column_number = 0
                    for letter in column:
                        column_number = column_number * 26 + ord(letter) - ord("A") + 1
                    text = values[knob_row - 1][column_number - 1].strip()
                    # Some charts mirror the dial window to the vocal line without
                    # the dial glyph or its placeholder continuation dash.
                    raw = source_cell["text"].strip()
                    if text != raw and text.replace("d", "") != raw and not (text == "d" and raw == "-"):
                        continue
                    rotation_cells[f"{column}{knob_row}"] = {
                        "targetRow": target_row, "text": text,
                        "from": window["begin"]["beat"] if index == 0 else 0,
                        "to": window["end"]["beat"] if index == len(window["sources"]) - 1 else mapping["meter"]["numerator"],
                    }
    sections = {}
    bar_row = values[mapping["barRow"] - 1]
    section_row = values[mapping["sectionRow"] - 1]
    section = ""
    for index, bar in enumerate(bar_row):
        if index < len(section_row) and section_row[index].strip():
            section = section_row[index].strip()
        if index and bar.strip():
            sections[str(index + 1)] = [bar.strip(), section]
    songs[str(source["sheetId"])] = {
        "defaults": defaults, "named": named, "rows": row_labels, "sections": sections,
        "rotationCells": rotation_cells, "tuned": tuned,
    }

Path(sys.argv[2]).write_text(json.dumps({"revision": revision, "songs": songs},
                                      sort_keys=True, indent=2) + "\n")
