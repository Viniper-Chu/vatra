/** 单个附件（文件 / 图片）的体积上限。 */
export const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;

/** 单次离线语音转写的音频体积上限。 */
export const MAX_VOICE_BYTES = 18 * 1024 * 1024;

/**
 * 本地 RPC 请求体上限：由最大单件载荷按 base64（4/3 膨胀）推出，再留 2 MB 给 JSON 外壳与其余字段，
 * 保证附件 / 语音上限真正可达（P-7 决定：上调 RPC 上限）。
 */
export const MAX_RPC_BODY_BYTES = Math.ceil((Math.max(MAX_ATTACHMENT_BYTES, MAX_VOICE_BYTES) * 4) / 3) + 2 * 1024 * 1024;
