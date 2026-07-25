import assert from "node:assert/strict";
import ExcelJS from "exceljs";
import { spreadsheetToQueueRows } from "../src/queue-import.ts";

const book = new ExcelJS.Workbook();
const products = book.addWorksheet("产品");
products.addRows([
  ["编号", "名称", "状态"],
  ["A-01", "Alpha", "待处理"],
  ["A-02", "Beta", ""],
]);
const fileBase64 = Buffer.from(await book.xlsx.writeBuffer()).toString("base64");
const imported = await spreadsheetToQueueRows({ fileName: "产品.xlsx", fileBase64 });
assert.equal(imported.sheetName, "产品");
assert.deepEqual(imported.headers, ["编号", "名称", "状态"]);
assert.equal(imported.items.length, 2);
assert.equal(imported.items[0].sourceKey, "Excel 第 2 行 · A-01");
assert.deepEqual(imported.items[1].payload, { 编号: "A-02", 名称: "Beta", 状态: null });

const additions = book.addWorksheet("补充产品");
additions.addRows([["编号", "名称"], ["B-01", "Gamma"]]);
const multi = await spreadsheetToQueueRows({
  fileName: "多表.xlsx",
  fileBase64: Buffer.from(await book.xlsx.writeBuffer()).toString("base64"),
});
assert.deepEqual(multi.sheetNames, ["产品", "补充产品"]);
assert.equal(multi.items.length, 3, "多工作表必须全部导入");
assert.equal(multi.items[2].sourceKey, "补充产品 第 2 行 · B-01");

const csv = await spreadsheetToQueueRows({
  fileName: "robots.csv",
  fileBase64: Buffer.from("id,name,note\nr1,Robot A,\nr2,Robot B,ready\n").toString("base64"),
});
assert.equal(csv.items.length, 2);
assert.deepEqual(csv.items[0].payload, { id: "r1", name: "Robot A", note: null });

const duplicates = new ExcelJS.Workbook();
duplicates.addWorksheet("重复").addRows([["名称", "名称"], ["A", "B"]]);
const duplicateFileBase64 = Buffer.from(await duplicates.xlsx.writeBuffer()).toString("base64");
await assert.rejects(() => spreadsheetToQueueRows({
  fileName: "重复.xlsx",
  fileBase64: duplicateFileBase64,
}), /列名不能重复/);
await assert.rejects(() => spreadsheetToQueueRows({ fileName: "产品.xls", fileBase64 }), /只支持/);
await assert.rejects(() => spreadsheetToQueueRows({ fileName: "损坏.xlsx", fileBase64: Buffer.from("not-xlsx").toString("base64") }), /无法读取/);

console.log("✅ 表格队列导入：XLSX/CSV、逐行隔离、空值、多工作表和格式拒绝通过");
