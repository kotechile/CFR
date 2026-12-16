import { zipSync, strToU8 } from "fflate";
import { readFileSync } from "node:fs";
const fixture = readFileSync(
  new URL("./aichieve/orders-synthetic.csv", import.meta.url),
  "utf8",
).trim();
export function workbook(extra: Record<string, Uint8Array> = {}, formula = "") {
  const rows = fixture
    .split(/\r?\n/)
    .map(
      (row, i) =>
        '<row r="' +
        (i + 1) +
        '">' +
        row
          .split(",")
          .map(
            (v, j) =>
              '<c r="' +
              String.fromCharCode(65 + j) +
              (i + 1) +
              '" t="inlineStr">' +
              formula +
              "<is><t>" +
              v +
              "</t></is></c>",
          )
          .join("") +
        "</row>",
    )
    .join("");
  return zipSync({
    "[Content_Types].xml": strToU8("<Types/>"),
    "xl/workbook.xml": strToU8(
      '<workbook><sheets><sheet name="Orders"/></sheets></workbook>',
    ),
    "xl/worksheets/sheet1.xml": strToU8(
      "<worksheet><sheetData>" + rows + "</sheetData></worksheet>",
    ),
    ...extra,
  });
}
