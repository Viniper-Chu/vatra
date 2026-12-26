/** 本机路径 ↔ file:// 地址的唯一转换；`#`、`?` 等在路径中合法的字符须编码，否则会被当作锚点或查询截断。 */
export function toFileUrl(absPath: string): string {
  const norm = absPath.replace(/\\/gu, "/");
  const prefixed = norm.startsWith("/") ? norm : `/${norm}`;
  return `file://${encodeURI(prefixed).replace(/#/gu, "%23").replace(/\?/gu, "%3F")}`;
}

/** 相对路径按工作区解析为 file:// 地址；已是地址的原样返回，无工作区可依时返回原路径。 */
export function resolveFileUrl(filePath: string, workspaceDir?: string | null): string {
  if (/^(?:data:|https?:|file:)/iu.test(filePath)) return filePath;
  if (/^[/\\]/u.test(filePath)) return toFileUrl(filePath);
  if (!workspaceDir) return filePath;
  return toFileUrl(`${workspaceDir.replace(/[/\\]+$/u, "")}/${filePath.replace(/^\.\//u, "")}`);
}
