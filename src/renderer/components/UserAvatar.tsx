import React from "react";
import { MAX_AVATAR_DATA_URL_CHARS } from "../../shared/protocol";

interface AvatarPresetOption {
  id: string;
  label: string;
  dataUrl: string;
}

function encodeSvgDataUrl(svg: string): string {
  const b64 = typeof btoa === "function" ? btoa(svg) : Buffer.from(svg, "utf8").toString("base64");
  return `data:image/svg+xml;base64,${b64}`;
}

export const AVATAR_PRESETS: AvatarPresetOption[] = [
  {
    id: "obsidian-blue",
    label: "曜石钴蓝",
    dataUrl: encodeSvgDataUrl(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#1E3A8A"/><stop offset="100%" stop-color="#0F172A"/></linearGradient></defs><rect width="64" height="64" rx="32" fill="url(#g)"/><path d="M18 20 C24 38,29 47,32 47 C35 47,41 34,47 18" fill="none" stroke="#93C5FD" stroke-width="5" stroke-linecap="round"/><circle cx="46" cy="19" r="4" fill="#F59E0B"/></svg>',
    ),
  },
  {
    id: "coral-flame",
    label: "暖珊瑚火",
    dataUrl: encodeSvgDataUrl(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#3F211B"/><stop offset="100%" stop-color="#1C1917"/></linearGradient></defs><rect width="64" height="64" rx="32" fill="url(#g)"/><path d="M17 41 C22 25,31 16,45 17 C41 29,34 39,25 46" fill="none" stroke="#F06A3B" stroke-width="6.5" stroke-linecap="round"/><path d="M26 45 C32 37,39 29,48 25" fill="none" stroke="#FBBF24" stroke-width="3.6" stroke-linecap="round"/></svg>',
    ),
  },
  {
    id: "jade-orb",
    label: "青玉双环",
    dataUrl: encodeSvgDataUrl(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#064E3B"/><stop offset="100%" stop-color="#0F172A"/></linearGradient></defs><rect width="64" height="64" rx="32" fill="url(#g)"/><circle cx="28" cy="34" r="12" fill="none" stroke="#34D399" stroke-width="4"/><circle cx="38" cy="28" r="9" fill="none" stroke="#6EE7B7" stroke-width="3.5"/></svg>',
    ),
  },
  {
    id: "amber-spark",
    label: "琥珀星芒",
    dataUrl: encodeSvgDataUrl(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#312E81"/><stop offset="100%" stop-color="#1E1B4B"/></linearGradient></defs><rect width="64" height="64" rx="32" fill="url(#g)"/><path d="M32 13 L36 28 L51 32 L36 36 L32 51 L28 36 L13 32 L28 28 Z" fill="#FCD34D"/></svg>',
    ),
  },
  {
    id: "ink-wave",
    label: "墨韵极简",
    dataUrl: encodeSvgDataUrl(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="32" fill="#18181B"/><path d="M12 36 C19 24,27 24,32 32 C37 40,45 40,52 28" fill="none" stroke="#F4F4F5" stroke-width="4.5" stroke-linecap="round"/><circle cx="32" cy="22" r="3" fill="#D97757"/></svg>',
    ),
  },
];

export async function resizeImageFileToAvatarDataUrl(file: File): Promise<string> {
  if (!file.type.startsWith("image/")) {
    throw new Error("请选择 PNG、JPG、WebP、GIF 或 SVG 图片文件。");
  }
  if (file.size > 8 * 1024 * 1024) {
    throw new Error("图片体积过大，请选择 8MB 以内的图片。");
  }
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("无法解码所选图片。"));
      el.src = objectUrl;
    });
    const size = 192;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("当前环境无法初始化画布。");
    const side = Math.max(1, Math.min(img.naturalWidth || img.width, img.naturalHeight || img.height));
    const sx = Math.max(0, Math.floor(((img.naturalWidth || img.width) - side) / 2));
    const sy = Math.max(0, Math.floor(((img.naturalHeight || img.height) - side) / 2));
    ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size);
    const webp = canvas.toDataURL("image/webp", 0.88);
    const out = webp.startsWith("data:image/webp") ? webp : canvas.toDataURL("image/png");
    if (out.length > MAX_AVATAR_DATA_URL_CHARS) {
      throw new Error("处理后的头像数据超出存储限制，请换用更简洁的图片。");
    }
    return out;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export const UserAvatar: React.FC<{
  avatarDataUrl?: string | null;
  size?: number;
  className?: string;
  label?: string;
}> = ({ avatarDataUrl, size = 28, className, label = "V" }) => {
  const style: React.CSSProperties = {
    width: size,
    height: size,
    fontSize: Math.max(10, Math.round(size * 0.44)),
  };
  const cls = className ? `v-user-avatar ${className}` : "v-user-avatar";
  return avatarDataUrl ? (
    <span className={cls} style={style} aria-hidden="true">
      <img src={avatarDataUrl} alt="" className="v-user-avatar-img" />
    </span>
  ) : (
    <span className={cls} style={style} aria-hidden="true">
      {label}
    </span>
  );
};
