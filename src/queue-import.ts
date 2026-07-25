import { Buffer } from "node:buffer";
import { Readable } from "node:stream";
import ExcelJS from "exceljs";

export interface SpreadsheetQueueImport {
	fileName: string;
	fileBase64: string;
}

export interface SpreadsheetQueueRow {
	sourceKey: string;
	payload: Record<string, string | null>;
}

export interface SpreadsheetQueueRows {
	sheetName: string;
	sheetNames: string[];
	headers: string[];
	items: SpreadsheetQueueRow[];
}

const SUPPORTED = /\.(xlsx|csv)$/i;
const IDENTITY_HEADER = /^(id|code|name|编号|名称|产品名|公司名)$/i;

/** 把表格冻结成逐行输入；队列与普通会话永远不会收到整份工作簿。 */
export async function spreadsheetToQueueRows(source: SpreadsheetQueueImport): Promise<SpreadsheetQueueRows> {
	const fileName = source.fileName.trim();
	if (!SUPPORTED.test(fileName)) throw new Error("只支持 .xlsx 或 .csv 文件");
	if (!source.fileBase64 || !/^[A-Za-z0-9+/=\s]+$/.test(source.fileBase64)) throw new Error("表格文件内容无效");
	const bytes = Buffer.from(source.fileBase64.replace(/\s/g, ""), "base64");
	if (!bytes.length) throw new Error("表格文件为空");
	if (bytes.length > 20 * 1024 * 1024) throw new Error("表格文件超过 20 MB；请拆分后导入");

	const book = new ExcelJS.Workbook();
	try {
		if (/\.csv$/i.test(fileName)) await book.csv.read(Readable.from([bytes]));
		// exceljs 的声明仍绑定旧版 Node Buffer；运行时两者是同一份字节。
		else await book.xlsx.load(bytes as never);
	} catch {
		throw new Error("无法读取该表格，请确认文件没有损坏、加密或使用了不支持的格式");
	}
	if (!book.worksheets.length) throw new Error("表格中没有可导入的工作表");

	const items: SpreadsheetQueueRow[] = [];
	const sheetNames: string[] = [];
	const allHeaders = new Set<string>();
	for (const sheet of book.worksheets) {
		const columnCount = sheet.columnCount;
		if (!columnCount) continue;
		const headerRow = sheet.getRow(1);
		const headers = Array.from(
			{ length: columnCount },
			(_, index) => headerRow.getCell(index + 1).text.trim() || `列${index + 1}`,
		);
		if (new Set(headers).size !== headers.length) throw new Error(`工作表“${sheet.name}”列名不能重复，请先修改表头`);

		const rows: Array<{ rowNumber: number; values: string[] }> = [];
		sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
			if (rowNumber === 1) return;
			const values = Array.from({ length: columnCount }, (_, index) => row.getCell(index + 1).text);
			if (values.some((value) => value.trim())) rows.push({ rowNumber, values });
		});
		if (!rows.length) continue;

		sheetNames.push(sheet.name);
		headers.forEach((header) => allHeaders.add(header));
		const identityColumn = headers.findIndex((header) => IDENTITY_HEADER.test(header));
		for (const row of rows) {
			const payload = Object.fromEntries(headers.map((header, column) => {
				const value = row.values[column];
				return [header, value == null || !value.trim() ? null : value];
			}));
			const identity = identityColumn >= 0 ? String(row.values[identityColumn] ?? "").trim().slice(0, 120) : "";
			const location = book.worksheets.length === 1 ? `Excel 第 ${row.rowNumber} 行` : `${sheet.name} 第 ${row.rowNumber} 行`;
			items.push({ sourceKey: `${location}${identity ? ` · ${identity}` : ""}`, payload });
		}
	}

	if (!items.length) throw new Error("表格中没有可处理的数据行");
	if (items.length > 10_000) throw new Error("单个队列最多导入 10000 行，请拆分后导入");
	return { sheetName: sheetNames.join("、"), sheetNames, headers: [...allHeaders], items };
}
