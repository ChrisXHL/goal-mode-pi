import { realpathSync, statSync } from "node:fs";

/** 普通会话、队列和服务端共用的项目身份；不属于任何一个业务模块。 */
export function canonicalProjectCwd(cwd: string): string {
	try {
		const canonical = realpathSync(cwd);
		if (!statSync(canonical).isDirectory()) throw new Error("not a directory");
		return canonical;
	} catch {
		throw new Error(`项目目录不存在：${cwd}`);
	}
}
