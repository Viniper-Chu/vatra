import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { resolvePythonBinary } from "./python-runner";
import { errorMessage } from "../shared/errors";
import { MAX_VOICE_BYTES } from "../shared/payload-limits";

const execFileAsync = promisify(execFile);

const SIMPLIFY_JXA = `ObjC.import("Foundation");
function run() {
  const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  const text = $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding);
  return ObjC.unwrap(text.stringByApplyingTransformReverse("Traditional-Simplified", false));
}`;

function resolveSttPythonBinary(): string | null {
  const candidates: string[] = [];
  if (process.env.VATRA_STT_PYTHON?.trim()) {
    candidates.push(process.env.VATRA_STT_PYTHON.trim());
  }
  const home = homedir();
  if (home) {
    candidates.push(join(home, ".hermes", "hermes-agent", "venv", "bin", "python"));
    candidates.push(join(home, ".hermes", "hermes-agent", "venv", "bin", "python3"));
  }
  const basePy = resolvePythonBinary();
  if (basePy) candidates.push(basePy);
  for (const cand of candidates) {
    if (cand && existsSync(cand)) return cand;
  }
  return null;
}

async function simplifyChineseText(text: string): Promise<string> {
  if (!text.trim() || process.platform !== "darwin") return text.trim();
  try {
    const { stdout } = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      const child = execFile(
        "/usr/bin/osascript",
        ["-l", "JavaScript", "-e", SIMPLIFY_JXA],
        { timeout: 8000, maxBuffer: 2 * 1024 * 1024 },
        (err, out, errOut) => {
          if (err) reject(err);
          else resolve({ stdout: out, stderr: errOut });
        },
      );
      child.stdin?.write(text, "utf8");
      child.stdin?.end();
    });
    return stdout.trim() || text.trim();
  } catch {
    return text.trim();
  }
}

export async function transcribeOfflineWavBase64(wavBase64: string): Promise<{
  ok: boolean;
  transcript: string;
  engine: string;
  error?: string;
}> {
  if (process.env.VATRA_MOCK_STT_TEXT !== undefined) {
    const simplified = await simplifyChineseText(process.env.VATRA_MOCK_STT_TEXT);
    return { ok: true, transcript: simplified, engine: "mock-stt" };
  }

  const cleanB64 = wavBase64.replace(/^data:audio\/[^;]+;base64,/iu, "").trim();
  if (!cleanB64) {
    return { ok: false, transcript: "", engine: "offline-whisper", error: "未收到有效的音频数据。" };
  }
  const buf = Buffer.from(cleanB64, "base64");
  if (buf.byteLength < 64 || buf.byteLength > MAX_VOICE_BYTES) {
    return { ok: false, transcript: "", engine: "offline-whisper", error: "音频时长过短或超出单次 18 MB 限制。" };
  }

  const pyBin = resolveSttPythonBinary();
  if (!pyBin) {
    return {
      ok: false,
      transcript: "",
      engine: "offline-whisper",
      error: "未在本机找到离线语音转写 Python 环境（faster_whisper）。",
    };
  }

  const workDir = mkdtempSync(join(tmpdir(), "vatra-stt-"));
  const wavPath = join(workDir, "input.wav");
  try {
    writeFileSync(wavPath, buf);
    const pyScript = [
      "import json, sys",
      "try:",
      "    from faster_whisper import WhisperModel",
      "except Exception as exc:",
      '    print(json.dumps({"ok": False, "error": f"当前环境缺少 faster_whisper：{exc}"}))',
      "    sys.exit(0)",
      "try:",
      '    model = WhisperModel("base", device="cpu", compute_type="int8", local_files_only=True)',
      '    segments, _ = model.transcribe(sys.argv[1], language="zh", vad_filter=True)',
      '    text = "".join(s.text for s in segments).strip()',
      '    print(json.dumps({"ok": True, "text": text}, ensure_ascii=False))',
      "except Exception as exc:",
      '    print(json.dumps({"ok": False, "error": f"离线 Whisper 模型未缓存或识别失败：{exc}"}, ensure_ascii=False))',
    ].join("\n");

    const { stdout } = await execFileAsync(pyBin, ["-c", pyScript, wavPath], {
      timeout: 45000,
      maxBuffer: 4 * 1024 * 1024,
      env: {
        ...process.env,
        PYTHONDONTWRITEBYTECODE: "1",
        HF_HUB_OFFLINE: "1",
        TRANSFORMERS_OFFLINE: "1",
      },
    });
    const parsed = JSON.parse(stdout.trim() || "{}") as { ok?: boolean; text?: string; error?: string };
    if (!parsed.ok) {
      return {
        ok: false,
        transcript: "",
        engine: "local-whisper-base",
        error: parsed.error || "离线语音识别失败。",
      };
    }
    const simplified = await simplifyChineseText(parsed.text || "");
    if (!simplified) {
      return {
        ok: false,
        transcript: "",
        engine: "local-whisper-base",
        error: "未识别出有效语音文字，请靠近麦克风重试。",
      };
    }
    return {
      ok: true,
      transcript: simplified,
      engine: "local-whisper-base",
    };
  } catch (err) {
    return {
      ok: false,
      transcript: "",
      engine: "local-whisper-base",
      error: errorMessage(err),
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
