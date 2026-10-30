# Writes labelling.xlsx, the 2021 labelling dataset layout with hand-written rows (not copied from
# the dataset, whose licence does not allow redistribution here), and labelling-swapped-units.xlsx,
# the same with the (kJ) and (kcal) unit cells swapped, and labelling-padded-code.xlsx, with spaces
# around one food code. Run: python3 make-labelling.py
import zipfile
from xml.sax.saxutils import escape

NOTES = [
    ["Notes"],
    ["UK Composition of Foods Labelling dataset 2021, A Author, B Author; Test Institute, April 2021"],
]
SHEET = [
    [None, None, None, None, None, None, None, "per 100g"],
    ["Food Code", "Food Name", "Description", "Group", "Previous", "Main data references", "Footnote",
     "Energy ", "Energy ", "Fat", "Saturates", "Carbohydrate", "Sugars", "Starch", "Fibre", "Protein", "Salt"],
    [None, None, None, None, None, None, None,
     "(kJ)", "(kcal)", "(g)", "(g)", "(g)", "(g)", "(g)", "(g)", "(g)", "(g)"],
    ["12-901", "Cheese, Cheddar, test", "Hand-written", "BA", None, "Test", None,
     1725.0833333333333, 416, 34.9, 21.7, 0.1, 0.1, 0, 0, 25.4, 1.8],
    ["11-902", "Oats, rolled, test", "Hand-written", "AB", None, "Test", None,
     1580, 375, 8.1, 1.5, 60.4, 1.1, 59.3, 9, 10.9, "N"],
    ["14-903", "Apples, eating, test", "Hand-written", "FA", None, "Test", None,
     None, 51, 0.1, "N", 11.6, 11.6, 0, 1.8, 0.6, None],
]


def column(index):
    name = ""
    index += 1
    while index:
        index, rest = divmod(index - 1, 26)
        name = chr(65 + rest) + name
    return name


def sheet_xml(rows, strings):
    out = []
    for r, row in enumerate(rows, start=1):
        cells = []
        for c, value in enumerate(row):
            ref = f"{column(c)}{r}"
            if value is None:
                continue
            if isinstance(value, str):
                if value not in strings:
                    strings.append(value)
                cells.append(f'<c r="{ref}" t="s"><v>{strings.index(value)}</v></c>')
            else:
                cells.append(f'<c r="{ref}"><v>{value!r}</v></c>')
        out.append(f'<row r="{r}">{"".join(cells)}</row>')
    return ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
            f'<sheetData>{"".join(out)}</sheetData></worksheet>')




def write(path, sheet_rows):
    strings = []
    sheets = [("Dataset notes", sheet_xml(NOTES, strings)), ("Labelling dataset", sheet_xml(sheet_rows, strings))]
    main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
    rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml",
                   '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                   '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
                   '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
                   '<Default Extension="xml" ContentType="application/xml"/>'
                   '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
                   '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>'
                   + "".join(f'<Override PartName="/xl/worksheets/sheet{i}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
                             for i in range(1, len(sheets) + 1))
                   + '</Types>')
        z.writestr("_rels/.rels",
                   '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                   '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                   f'<Relationship Id="rId1" Type="{rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>')
        z.writestr("xl/workbook.xml",
                   f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="{main}" xmlns:r="{rel}"><sheets>'
                   + "".join(f'<sheet name="{escape(name)}" sheetId="{i}" r:id="rId{i}"/>' for i, (name, _) in enumerate(sheets, start=1))
                   + '</sheets></workbook>')
        z.writestr("xl/_rels/workbook.xml.rels",
                   '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                   '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                   + "".join(f'<Relationship Id="rId{i}" Type="{rel}/worksheet" Target="worksheets/sheet{i}.xml"/>' for i in range(1, len(sheets) + 1))
                   + f'<Relationship Id="rId{len(sheets) + 1}" Type="{rel}/sharedStrings" Target="sharedStrings.xml"/></Relationships>')
        for i, (_, xml) in enumerate(sheets, start=1):
            z.writestr(f"xl/worksheets/sheet{i}.xml", xml)
        z.writestr("xl/sharedStrings.xml",
                   f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><sst xmlns="{main}" count="{len(strings)}" uniqueCount="{len(strings)}">'
                   + "".join(f'<si><t xml:space="preserve">{escape(s)}</t></si>' for s in strings) + '</sst>')


write("labelling.xlsx", SHEET)
swapped_units = list(SHEET[2])
swapped_units[7], swapped_units[8] = swapped_units[8], swapped_units[7]
write("labelling-swapped-units.xlsx", [SHEET[0], SHEET[1], swapped_units, *SHEET[3:]])
padded = list(SHEET[3])
padded[0] = " 12-901 "
write("labelling-padded-code.xlsx", [*SHEET[:3], padded, *SHEET[4:]])
