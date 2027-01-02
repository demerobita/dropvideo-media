import http from "node:http";
import path from "node:path";
import { createReadStream, createWriteStream, existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { spawn } from "node:child_process";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdtemp, rm, stat, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { lookup } from "node:dns/promises";
import { Readable } from "node:stream";

const VERSION = "1.1.5";
const PORT = Number(process.env.PORT || 7860);
const TOKEN = String(process.env.MEDIA_SERVICE_TOKEN || "");
const MAX_SOURCE_MB = Number(process.env.MAX_SOURCE_MB || 1000);
const MAX_OUTPUT_MB = Number(process.env.MAX_OUTPUT_MB || 600);
const MAX_DURATION_SECONDS = Number(process.env.MAX_DURATION_SECONDS || 1800);
const MAX_CONCURRENT_JOBS = Number(process.env.MAX_CONCURRENT_JOBS || 2);
const JOB_TTL_MS = Number(process.env.JOB_TTL_MINUTES || 30) * 60000;

const PLATFORMS = {
  youtube: ["youtube.com", "youtu.be", "youtube-nocookie.com"],
  tiktok: ["tiktok.com"],
  instagram: ["instagram.com"],
  facebook: ["facebook.com", "fb.watch"],
  x: ["x.com", "twitter.com"],
  vimeo: ["vimeo.com"],
  dailymotion: ["dailymotion.com"],
  twitch: ["twitch.tv"],
  soundcloud: ["soundcloud.com"],
  bilibili: ["bilibili.com"],
  rumble: ["rumble.com"],
};

const ENABLED_PLATFORMS = new Set(
  String(process.env.ENABLED_PLATFORMS || "youtube,tiktok,instagram,facebook,x,vimeo,dailymotion,twitch,soundcloud")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean),
);

const OPTION_PATTERN = /^(v-best|v-\d{3,4}|a-best)$/;
const YT_DLP_PROXY = String(process.env.YTDLP_PROXY || "").trim();
const YT_DLP_IMPERSONATE = String(process.env.YTDLP_IMPERSONATE || "").trim();
const YT_DLP_VERBOSE = /^(1|true|yes)$/i.test(String(process.env.YTDLP_VERBOSE || ""));
const YT_DLP_FORCE_IPV6 = /^(1|true|yes)$/i.test(String(process.env.YTDLP_FORCE_IPV6 || ""));
const YT_DLP_YOUTUBE_CLIENTS = String(process.env.YTDLP_YOUTUBE_CLIENTS || "mweb,tv,web_safari")
  .split(",").map((client) => client.trim().toLowerCase()).filter((client) => /^[a-z0-9_]+$/.test(client));
const YT_DLP_COOKIES_PATH = (() => {
  let raw = "";
  for (const secretPath of ["/etc/secrets/cookies.txt", "/app/cookies.txt"]) {
    if (existsSync(secretPath)) {
      try { raw = readFileSync(secretPath, "utf8"); break; } catch { /* ignore */ }
    }
  }
  if (!raw && process.env.YTDLP_COOKIES_B64) {
    try { raw = Buffer.from(process.env.YTDLP_COOKIES_B64, "base64").toString("utf8"); } catch { raw = ""; }
  }
  if (!raw && process.env.YTDLP_COOKIES) {
    raw = String(process.env.YTDLP_COOKIES);
  }
  raw = raw.replace(/\r\n/g, "\n").trim();
  if (!raw || !raw.includes("\t")) return "";
  try {
    mkdirSync("/tmp/dropvideo", { recursive: true });
    const file = "/tmp/dropvideo/cookies.txt";
    writeFileSync(file, `${raw}\n`, { mode: 0o600 });
    return file;
  } catch {
    return "";
  }
})();

function ytDlpArgsFor(urlOrHost, { skipCookies = false, playerClients = null } = {}) {
  let host = "";
  try { host = new URL(urlOrHost).hostname.toLowerCase(); } catch { host = String(urlOrHost || "").toLowerCase(); }
  const isYouTube = platformOf(host) === "youtube";
  const args = [
    "--ignore-config",
    "--js-runtimes", "node",
    "--remote-components", "ejs:github",
    ...(YT_DLP_VERBOSE ? ["--verbose"] : []),
    ...(YT_DLP_FORCE_IPV6 ? ["--force-ipv6"] : []),
    ...(YT_DLP_PROXY ? ["--proxy", YT_DLP_PROXY] : []),
    ...(YT_DLP_IMPERSONATE ? ["--impersonate", YT_DLP_IMPERSONATE] : []),
  ];
  if (isYouTube) {
    // Use the long-lived local HTTP provider to avoid yt-dlp's 15-second
    // one-shot script startup timeout on cold or busy Render instances.
    args.push("--extractor-args", `youtube:player_client=${playerClients || YT_DLP_YOUTUBE_CLIENTS.join(",") || "mweb,tv,web_safari"}`);
    args.push("--extractor-args", "youtubepot-bgutilhttp:base_url=http://127.0.0.1:4416");
    if (!skipCookies && YT_DLP_COOKIES_PATH) args.push("--cookies", YT_DLP_COOKIES_PATH);
  }
  return args;
}
const jobs = new Map();
const previewCache = new Map();
const streamInfoCache = new Map();
const analyzeCache = new Map();
let activeJobs = 0;
let ytDlpAvailable = false;
let ytDlpVersion = null;
let potProviderReady = false;
let potProviderProcess = null;

function logYtDlpDiagnostics(stderr, context) {
  if (!YT_DLP_VERBOSE) return;
  const lines = String(stderr || "").split(/\r?\n/);
  const safeLines = lines.filter((line) =>
    /PO Token Providers:|Generating a (?:gvs|player) PO Token|PO Token Provider .*?(?:success|failed|error)|Requested format is not available|Sign in to confirm|HTTP Error 429|HTTP Error 403|nsig extraction failed|timed out after 15\.0 seconds/i.test(line));
  for (const line of safeLines.slice(-12)) {
    // Keep only fixed diagnostic phrases; never echo URLs, cookies, headers, or token values.
    const safe = line.match(/(?:PO Token Providers:.*|Generating a (?:gvs|player) PO Token for [a-z0-9_ -]+ via [a-z0-9_.-]+|PO Token Provider [a-z0-9_.-]+ (?:success|failed|error)|Requested format is not available|Sign in to confirm|HTTP Error (?:429|403)|nsig extraction failed|timed out after 15\.0 seconds)/i)?.[0];
    if (safe) console.log(`[yt-dlp:${context}] ${safe.slice(0, 240)}`);
  }
}

async function startPotProvider() {
  try {
    potProviderProcess = spawn("node", ["build/main.js"], {
      cwd: "/opt/bgutil-ytdlp-pot-provider/server",
      stdio: ["ignore", "ignore", "ignore"],
    });
    potProviderProcess.on("error", () => { potProviderReady = false; });
    potProviderProcess.on("exit", () => { potProviderReady = false; });
    for (let attempt = 0; attempt < 30; attempt += 1) {
      if (potProviderProcess.exitCode !== null) break;
      try {
        const response = await fetch("http://127.0.0.1:4416/ping", { signal: AbortSignal.timeout(1000) });
        if (response.ok) { potProviderReady = true; return true; }
      } catch { /* provider is still starting */ }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  } catch { /* report provider status and keep health endpoint available */ }
  potProviderReady = false;
  return false;
}

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function json(response, status, body) {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  response.end(payload);
}

function authorized(request) {
  if (!TOKEN) return false;
  const header = String(request.headers.authorization || "");
  if (!header.startsWith("Bearer ")) return false;
  const given = createHash("sha256").update(header.slice(7)).digest();
  const expected = createHash("sha256").update(TOKEN).digest();
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function isPrivateAddress(address) {
  const value = String(address || "");
  if (value.includes(":")) {
    const lower = value.toLowerCase();
    return (
      lower === "::1" || lower === "::" || lower.startsWith("fe80") || lower.startsWith("fc") ||
      lower.startsWith("fd") || lower.startsWith("::ffff:127") || lower.startsWith("::ffff:10.") ||
      lower.startsWith("::ffff:192.168")
    );
  }
  const parts = value.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return a >= 224;
}

async function guardUrl(raw) {
  let url;
  try { url = new URL(String(raw || "").trim()); } catch { throw new HttpError(400, "invalid_url", "That doesn't look like a valid link."); }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new HttpError(400, "invalid_url", "Only http and https links are supported.");
  if (url.username || url.password) throw new HttpError(400, "invalid_url", "Links that carry credentials aren't supported.");
  if (url.port && url.port !== "80" && url.port !== "443") throw new HttpError(400, "blocked_host", "That host uses a port this service doesn't fetch from.");
  const host = url.hostname.toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".lan")) {
    throw new HttpError(400, "blocked_host", "That address isn't a public web host.");
  }
  let addresses = [];
  try { addresses = await lookup(host, { all: true }); } catch { throw new HttpError(400, "unreachable", "That host couldn't be resolved."); }
  if (!addresses.length || addresses.some((entry) => isPrivateAddress(entry.address))) {
    throw new HttpError(400, "blocked_host", "That address isn't a public web host.");
  }
  return url;
}

function platformOf(hostname) {
  const host = hostname.toLowerCase();
  for (const [key, domains] of Object.entries(PLATFORMS)) {
    if (domains.some((domain) => host === domain || host.endsWith(`.${domain}`))) return key;
  }
  return null;
}

function runProcess(command, args, { timeoutMs = 60000, onLine, maxBytes = 8 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] }); } catch (error) { reject(error); return; }
    let stdout = "";
    let stderr = "";
    let bytes = 0;
    let overflow = false;
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("timeout")); }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > maxBytes) { overflow = true; child.kill("SIGKILL"); return; }
      const text = chunk.toString();
      stdout += text;
      if (onLine) text.split(/\r?\n/).forEach((line) => line && onLine(line));
    });
    child.stderr.on("data", (chunk) => {
      const text = chunk.toString();
      stderr = (stderr + text).slice(-4000);
      if (onLine) text.split(/\r?\n/).forEach((line) => line && onLine(line));
    });
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (overflow) { reject(new Error("output_too_large")); return; }
      resolve({ code, stdout, stderr });
    });
  });
}

async function probe(input) {
  const { code, stdout } = await runProcess(
    "ffprobe",
    ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", "-rw_timeout", "20000000", input],
    { timeoutMs: 60000 },
  );
  if (code !== 0) throw new HttpError(422, "unsupported_media", "This source isn't a video or audio file this service can read.");
  const data = JSON.parse(stdout || "{}");
  const streams = Array.isArray(data.streams) ? data.streams : [];
  const video = streams.find((s) => s.codec_type === "video");
  const audio = streams.find((s) => s.codec_type === "audio");
  const duration = Number(data.format?.duration) || Number(video?.duration) || Number(audio?.duration) || 0;
  return {
    durationSeconds: duration > 0 ? Math.round(duration * 1000) / 1000 : null,
    width: video?.width || null,
    height: video?.height || null,
    videoCodec: video?.codec_name ? String(video.codec_name).toLowerCase() : null,
    kind: video ? "video" : audio ? "audio" : null,
    formatName: data.format?.format_name || "",
  };
}

async function remoteSize(url) {
  try {
    const response = await fetch(url, { method: "HEAD", redirect: "follow" });
    const length = Number(response.headers.get("content-length"));
    return Number.isFinite(length) && length > 0 ? length : null;
  } catch { return null; }
}

function containerOf(formatName, kind) {
  const name = String(formatName || "").toLowerCase();
  if (name.includes("mp4") || name.includes("mov")) return "mp4";
  if (name.includes("webm")) return "webm";
  if (name.includes("matroska")) return "mkv";
  if (name.includes("mp3")) return "mp3";
  if (name.includes("flac")) return "flac";
  if (name.includes("wav")) return "wav";
  if (name.includes("ogg")) return "ogg";
  return kind === "audio" ? "m4a" : "mp4";
}

async function ytDlpJson(url) {
  const runAnalyze = (opts) => runProcess(
    "yt-dlp",
    [...ytDlpArgsFor(url, opts), "-J", "--no-playlist", "--no-warnings", "--no-progress", "--socket-timeout", "15", "--retries", "2", url],
    { timeoutMs: 75000, maxBytes: 64 * 1024 * 1024 },
  );
  let { code, stdout, stderr } = await runAnalyze();
  logYtDlpDiagnostics(stderr, "analyze");
  if (code !== 0 && /Requested format is not available|No player URL available/i.test(stderr || "")) {
    ({ code, stdout, stderr } = await runAnalyze({ skipCookies: true, playerClients: "android_vr,ios,tv_simply" }));
    logYtDlpDiagnostics(stderr, "analyze-fallback");
  }
  if (code !== 0) {
    const detail = /ERROR:\s*(.+)/.exec(stderr || "");
    const tail = String(stderr || "").trim().split(/\r?\n/).pop() || "";
    const msg = detail ? detail[1].slice(0, 160) : tail.slice(0, 160);
    throw new HttpError(422, "platform_unavailable", msg ? `The source refused this page: ${msg}` : "This page couldn't be read by the extractor.");
  }
  let parsed;
  try { parsed = JSON.parse(stdout); } catch { throw new HttpError(502, "service_error", "The extractor returned an unreadable response."); }
  const maxHeight = Math.max(0, ...(Array.isArray(parsed?.formats) ? parsed.formats : []).map((f) => Number(f.height) || 0));
  if (maxHeight <= 360 && /youtu\.?be/i.test(url)) {
    const retry = await runAnalyze({ skipCookies: true, playerClients: "android_vr,ios,tv_simply" });
    logYtDlpDiagnostics(retry.stderr, "analyze-hd-fallback");
    if (retry.code === 0) {
      try {
        const retryParsed = JSON.parse(retry.stdout);
        const retryMax = Math.max(0, ...(Array.isArray(retryParsed?.formats) ? retryParsed.formats : []).map((f) => Number(f.height) || 0));
        if (retryMax > maxHeight) return retryParsed;
      } catch {}
    }
  }
  return parsed;
}

function cachePreviewUrl(pageUrl, streamUrl) {
  if (!streamUrl) return;
  previewCache.set(pageUrl, { streamUrl, expiresAt: Date.now() + 10 * 60000 });
  if (previewCache.size > 100) previewCache.delete(previewCache.keys().next().value);
}

function pickPreviewFormatUrl(info) {
  const formats = Array.isArray(info?.formats) ? info.formats : [];
  const progressive = formats.filter((f) => f.url && f.vcodec && f.vcodec !== "none" && f.acodec && f.acodec !== "none");
  const small = progressive.filter((f) => (f.ext === "mp4" || String(f.protocol || "").startsWith("http")) && Number(f.height) > 0 && Number(f.height) <= 480).sort((a, b) => Number(a.height) - Number(b.height));
  if (small[0]?.url) return small[0].url;
  const anyMp4 = progressive.find((f) => f.ext === "mp4" && f.url);
  if (anyMp4?.url) return anyMp4.url;
  if (progressive[0]?.url) return progressive[0].url;
  return typeof info?.url === "string" && info.url.startsWith("http") ? info.url : null;
}

async function resolvePreviewUrl(url) {
  const cached = previewCache.get(url.href);
  if (cached && cached.expiresAt > Date.now()) return cached.streamUrl;
  const platform = platformOf(url.hostname);
  let streamUrl = url.href;
  if (platform) {
    const { code, stdout } = await runProcess(
      "yt-dlp",
      [...ytDlpArgsFor(url.href), "-g", "-f", "b[height<=360][ext=mp4]/b[height<=480][ext=mp4]/b[ext=mp4]/b", "--no-playlist", "--no-warnings", "--socket-timeout", "15", url.href],
      { timeoutMs: 30000 },
    );
    const first = stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    if (code !== 0 || !first) throw new HttpError(422, "preview_unavailable", "Preview stream couldn't be loaded for this link.");
    streamUrl = first;
  }
  cachePreviewUrl(url.href, streamUrl);
  return streamUrl;
}

function selectorFor(optionId) {
  if (!OPTION_PATTERN.test(optionId)) throw new HttpError(400, "invalid_option", "That download option isn't available.");
  if (optionId === "v-best") return "bv*+ba/b";
  if (optionId === "a-best") return "ba[acodec^=mp4a]/ba/b";
  const height = Number(optionId.slice(2));
  // Require the requested tier. Falling back below the requested height would
  // falsely label a 720p result as 1080p or 2K.
  return `bv[height>=${height}][height<=${height}]+ba/b[height>=${height}][height<=${height}]`;
}

async function resolveStreamInfo(url, optionId) {
  const key = `${url.href}|${optionId}`;
  const cached = streamInfoCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.data;

  const selector = selectorFor(optionId);
  const { code, stdout } = await runProcess(
    "yt-dlp",
    [...ytDlpArgsFor(url.href), "-j", "-f", selector, "--no-playlist", "--no-warnings", "--socket-timeout", "15", url.href],
    { timeoutMs: 35000, maxBytes: 8 * 1024 * 1024 },
  );
  if (code !== 0 || !stdout.trim()) throw new HttpError(422, "stream_unavailable", "Could not resolve stream URLs.");
  const info = JSON.parse(stdout.trim().split(/\r?\n/)[0]);
  const req = Array.isArray(info.requested_formats) ? info.requested_formats : null;
  let data;
  if (req && req.length >= 2) {
    data = {
      mode: "dual",
      videoUrl: req[0].url,
      audioUrl: req[1].url,
      videoCodec: req[0].vcodec || null,
      height: req[0].height || null,
    };
  } else {
    data = {
      mode: "single",
      videoUrl: info.url,
      audioUrl: null,
      videoCodec: info.vcodec || null,
      height: info.height || null,
    };
  }
  if (!data.videoUrl) throw new HttpError(422, "stream_unavailable", "Stream URL missing.");
  streamInfoCache.set(key, { data, expiresAt: Date.now() + 10 * 60000 });
  if (streamInfoCache.size > 100) streamInfoCache.delete(streamInfoCache.keys().next().value);
  return data;
}

function platformOptions(info) {
  const formats = Array.isArray(info.formats) ? info.formats : [];
  const heights = [...new Set(formats.filter((f) => f.vcodec && f.vcodec !== "none" && Number(f.height) > 0).map((f) => Number(f.height)))].sort((a, b) => b - a);
  const options = [];
  for (const [height, label] of [[1440, "2K (1440p)"], [1080, "1080p"], [720, "720p"], [480, "480p"], [360, "360p"]]) {
    // Only advertise exact source heights: the download selector also requires
    // the exact tier so the displayed quality always matches the output.
    if (heights.includes(height)) options.push({ id: `v-${height}`, label: `${label} · MP4`, resolution: `${height}p`, container: "MP4", kind: "video", sizeBytes: null });
  }
  options.push({ id: "a-best", label: "MP3 · Audio only", resolution: null, container: "MP3", kind: "audio", sizeBytes: null });
  return options.slice(0, 8);
}

function signDownload(job) {
  const expires = Date.now() + 15 * 60000;
  const signature = createHmac("sha256", TOKEN).update(`${job.id}.${expires}`).digest("hex");
  return { token: `${expires}.${signature}`, expiresAt: new Date(expires).toISOString() };
}

function verifyDownload(jobId, token) {
  const [rawExpires, signature] = String(token || "").split(".");
  const expires = Number(rawExpires);
  if (!Number.isFinite(expires) || expires < Date.now() || !signature) return false;
  const expected = createHmac("sha256", TOKEN).update(`${jobId}.${expires}`).digest("hex");
  const given = Buffer.from(signature, "hex");
  const wanted = Buffer.from(expected, "hex");
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

function publicJob(job) {
  const ready = job.status === "complete";
  return {
    id: job.id, status: job.status, stage: job.stage, progress: Math.round(job.progress),
    sizeBytes: job.sizeBytes || 0, fileName: job.fileName || null, container: job.container || null,
    contentType: job.contentType || null, durationSeconds: job.durationSeconds || null,
    error: job.error || null, createdAt: job.createdAt, download: ready ? signDownload(job) : null,
  };
}

function scheduleCleanup(job) {
  setTimeout(() => { jobs.delete(job.id); if (job.dir) rm(job.dir, { recursive: true, force: true }).catch(() => {}); }, JOB_TTL_MS).unref?.();
}

async function downloadDirect(url, dir, onProgress) {
  const response = await fetch(url.href, { redirect: "follow" });
  if (!response.ok && response.status !== 206) throw new HttpError(422, "source_unavailable", "The source didn't return the file.");
  if (!response.body) throw new HttpError(422, "source_unavailable", "The source didn't return a readable file.");
  const declared = Number(response.headers.get("content-length")) || 0;
  if (declared > MAX_SOURCE_MB * 1024 * 1024) throw new HttpError(413, "too_large", `This file is larger than the service limit (${MAX_SOURCE_MB} MB).`);
  const target = path.join(dir, "source.bin");
  const output = createWriteStream(target);
  const reader = Readable.fromWeb(response.body);
  let received = 0;
  const limit = MAX_SOURCE_MB * 1024 * 1024;
  await new Promise((resolve, reject) => {
    reader.on("data", (chunk) => {
      received += chunk.length;
      if (received > limit) { reader.destroy(new Error("too_large")); return; }
      if (onProgress) onProgress(declared ? received / declared : null);
    });
    reader.on("error", reject);
    output.on("error", reject);
    output.on("finish", resolve);
    reader.pipe(output);
  });
  return target;
}

async function transcode({ input, dir, kind, trim, videoCodec, height, onProgress }) {
  const extension = kind === "audio" ? "mp3" : "mp4";
  const output = path.join(dir, `output.${extension}`);
  const isHighRes = Number(height) > 1080;
  const buildArgs = (copyVideo) => {
    const args = ["-y", "-hide_banner", "-loglevel", "error", "-progress", "pipe:1", "-nostats"];
    if (trim) args.push("-ss", trim.start.toFixed(3), "-i", input, "-t", (trim.end - trim.start).toFixed(3));
    else args.push("-i", input);
    if (kind === "audio") args.push("-vn", "-c:a", "libmp3lame", "-b:a", "192k");
    else if (copyVideo) args.push("-c:v", "copy", "-c:a", "aac", "-movflags", "+faststart");
    else args.push("-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", isHighRes ? "ultrafast" : "veryfast", "-crf", isHighRes ? "22" : "21", "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart");
    args.push(output);
    return args;
  };
  const total = trim ? trim.end - trim.start : 0;
  const run = (copyVideo) => runProcess("ffmpeg", buildArgs(copyVideo), {
    timeoutMs: 25 * 60000,
    onLine: (line) => { const m = /^out_time_ms=(\d+)/.exec(line); if (m && total > 0 && onProgress) onProgress(Math.min(1, Number(m[1]) / 1e6 / total)); },
  });
  const canCopy = kind === "video" && !trim && videoCodec === "h264";
  let result = await run(canCopy);
  if (result.code !== 0 && canCopy) result = await run(false);
  if (result.code !== 0) throw new HttpError(422, "processing_failed", `The file couldn't be prepared. ${String(result.stderr).split("\n").pop()?.slice(0, 140) || ""}`.trim());
  return output;
}

const isAdaptiveStream = (v) => { try { return /\.(m3u8|mpd)$/i.test(new URL(v).pathname); } catch { return false; } };

async function processJob(job) {
  try {
    job.status = "processing"; job.stage = "Fetching source"; job.progress = 12;
    let input;
    if (job.platform) {
      const selector = selectorFor(job.optionId);
      const runDownload = (opts) => {
        const args = [...ytDlpArgsFor(job.url, opts), "--no-playlist", "--no-warnings", "--newline", "--no-part", "-f", selector, "-o", path.join(job.dir, "source.%(ext)s")];
        if (job.optionId === "a-best") args.push("-x", "--audio-format", "mp3");
        args.push(job.url);
        return runProcess("yt-dlp", args, {
          timeoutMs: 10 * 60000,
          onLine: (line) => { const m = /\[download\]\s+(\d+(?:\.\d+)?)%/.exec(line); if (m) { job.progress = 12 + Math.min(1, Number(m[1]) / 100) * 42; job.stage = `Downloading source ${Math.floor(Number(m[1]))}%`; } },
        });
      };
      let { code, stderr } = await runDownload();
      logYtDlpDiagnostics(stderr, "download");
      if (code !== 0 && /Requested format is not available|No player URL available/i.test(stderr || "")) {
        ({ code, stderr } = await runDownload({ skipCookies: true, playerClients: "android_vr,ios,tv_simply" }));
        logYtDlpDiagnostics(stderr, "download-fallback");
      }
      if (code !== 0) throw new HttpError(422, "source_unavailable", `The source couldn't be downloaded. ${String(stderr).split("\n").pop()?.slice(0, 140) || ""}`.trim());
      const files = (await readdir(job.dir)).filter((n) => n.startsWith("source."));
      if (!files.length) throw new HttpError(422, "source_unavailable", "The source produced no file.");
      input = path.join(job.dir, files[0]);
    } else if (isAdaptiveStream(job.url)) {
      job.stage = "Reading the stream"; job.progress = 40; input = job.url;
    } else {
      input = await downloadDirect(job.url, job.dir, (ratio) => { job.progress = 12 + Math.min(1, ratio ?? 0.5) * 42; job.stage = ratio ? `Downloading source ${Math.floor(ratio * 100)}%` : "Downloading source"; });
    }
    if (job.cancelled) return;
    let sourceInfo = null;
    if (job.kind === "video" && !isAdaptiveStream(input)) sourceInfo = await probe(input).catch(() => null);
    job.stage = job.trim ? "Cutting the selected range" : sourceInfo?.videoCodec && sourceInfo.videoCodec !== "h264" ? "Converting to H.264 MP4" : "Preparing file";
    job.progress = 60;
    const output = await transcode({ input, dir: job.dir, kind: job.kind, trim: job.trim, videoCodec: sourceInfo?.videoCodec || null, height: sourceInfo?.height || null, onProgress: (r) => { job.progress = 60 + Math.min(1, r) * 32; } });
    if (job.cancelled) return;
    job.stage = "Verifying output"; job.progress = 95;
    const info = await probe(output);
    if (job.trim && info.durationSeconds) {
      const expected = job.trim.end - job.trim.start;
      if (Math.abs(info.durationSeconds - expected) > Math.max(2.5, expected * 0.08)) throw new HttpError(422, "trim_failed", "The cut section didn't come out at the expected length.");
    }
    const size = (await stat(output)).size;
    if (!size) throw new HttpError(422, "processing_failed", "The prepared file is empty.");
    if (size > MAX_OUTPUT_MB * 1024 * 1024) throw new HttpError(413, "too_large", `The prepared file is larger than the site's download limit (${MAX_OUTPUT_MB} MB).`);
    job.outputPath = output; job.sizeBytes = size; job.durationSeconds = info.durationSeconds;
    job.container = path.extname(output).slice(1) || "mp4";
    job.contentType = job.kind === "audio" ? "audio/mpeg" : "video/mp4";
    job.fileName = `dropvideo-${job.id.slice(0, 8)}.${job.container}`;
    job.status = "complete"; job.stage = "Ready"; job.progress = 100;
  } catch (error) {
    job.status = "failed"; job.stage = "Failed"; job.progress = 0;
    job.error = { code: error?.code || (error?.message === "timeout" ? "timeout" : "processing_failed"), message: error?.message === "timeout" ? "The source took too long to process." : error?.message || "The file couldn't be processed." };
  } finally {
    activeJobs = Math.max(0, activeJobs - 1);
  }
}

async function analyze(url) {
  const platform = platformOf(url.hostname);
  if (platform) {
    if (!ENABLED_PLATFORMS.has(platform)) throw new HttpError(422, "platform_disabled", `${platform} extraction isn't enabled on this service.`);
    if (!ytDlpAvailable) throw new HttpError(503, "platform_unavailable", "The platform extractor isn't installed on this service.");
    const cached = analyzeCache.get(url.href);
    if (cached && cached.expiresAt > Date.now()) return cached.data;
    const info = await ytDlpJson(url.href);
    if (info.is_live) throw new HttpError(422, "live_unsupported", "Live streams can't be saved while they're running.");
    const previewUrl = pickPreviewFormatUrl(info);
    if (previewUrl) cachePreviewUrl(url.href, previewUrl);
    const options = platformOptions(info);
    const data = {
      url: url.href, title: String(info.title || "Untitled media").slice(0, 160), sourceHost: url.hostname.replace(/^www\./, ""),
      contentType: "video/mp4", kind: "video", container: "mp4", durationSeconds: Number(info.duration) || null,
      sizeBytes: Number(info.filesize_approx) || null, acceptRanges: false, platform,
      thumbnail: typeof info.thumbnail === "string" ? info.thumbnail : null, options, best: options[0].id,
    };
    analyzeCache.set(url.href, { data, expiresAt: Date.now() + 5 * 60000 });
    if (analyzeCache.size > 100) analyzeCache.delete(analyzeCache.keys().next().value);
    return data;
  }
  const info = await probe(url.href);
  if (!info.kind) throw new HttpError(422, "unsupported_media", "This link isn't a video or audio file.");
  const sizeBytes = await remoteSize(url.href);
  if (sizeBytes && sizeBytes > MAX_SOURCE_MB * 1024 * 1024) throw new HttpError(413, "too_large", `This file is larger than the service limit (${MAX_SOURCE_MB} MB).`);
  const container = containerOf(info.formatName, info.kind);
  return {
    url: url.href, title: decodeURIComponent(url.pathname.split("/").filter(Boolean).pop() || url.hostname).slice(0, 160),
    sourceHost: url.hostname.replace(/^www\./, ""), contentType: info.kind === "audio" ? "audio/mp4" : "video/mp4",
    kind: info.kind, container, durationSeconds: info.durationSeconds, sizeBytes, acceptRanges: false, platform: null,
    options: [{ id: "source", label: info.kind === "audio" ? "Audio" : info.height ? `${info.height}p` : "Original quality", resolution: info.width && info.height ? `${info.width} × ${info.height}` : null, container: container.toUpperCase(), kind: info.kind, sizeBytes }],
    best: "source",
  };
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    request.on("data", (chunk) => { size += chunk.length; if (size > 64 * 1024) { reject(new HttpError(413, "payload_too_large", "That request was too large.")); request.destroy(); return; } chunks.push(chunk); });
    request.on("end", () => { if (!chunks.length) return resolve({}); try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { reject(new HttpError(400, "invalid_body", "That request wasn't valid JSON.")); } });
    request.on("error", reject);
  });
}

async function proxyUpstream(streamUrl, request, response) {
  const upstreamHeaders = { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36" };
  if (request.headers.range) upstreamHeaders.range = request.headers.range;
  const controller = new AbortController();
  request.on("close", () => controller.abort());
  const upstream = await fetch(streamUrl, { headers: upstreamHeaders, redirect: "follow", signal: controller.signal });
  if (!upstream.ok && upstream.status !== 206) throw new HttpError(502, "stream_unavailable", "Stream couldn't be fetched.");
  const outHeaders = {
    "content-type": upstream.headers.get("content-type") || "video/mp4",
    "accept-ranges": upstream.headers.get("accept-ranges") || "bytes",
    "cache-control": "private, max-age=300",
  };
  const len = upstream.headers.get("content-length");
  const range = upstream.headers.get("content-range");
  if (len) outHeaders["content-length"] = len;
  if (range) outHeaders["content-range"] = range;
  response.writeHead(upstream.status === 206 ? 206 : 200, outHeaders);
  if (upstream.body) {
    const nodeStream = Readable.fromWeb(upstream.body);
    nodeStream.on("error", () => { if (!response.destroyed) response.destroy(); });
    request.on("close", () => nodeStream.destroy());
    nodeStream.pipe(response);
  } else response.end();
}

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url || "/", "http://localhost");
  if (url.pathname === "/" && request.method === "GET") { json(response, 200, { ok: true, service: "dropvideo-media-service", version: VERSION }); return; }
  if (url.pathname === "/v1/health" && request.method === "GET") {
    json(response, 200, {
      ok: true, version: VERSION, engine: `ffmpeg+${ytDlpAvailable ? "yt-dlp" : "none"}`,
      ytDlpVersion,
      youtubeClients: YT_DLP_YOUTUBE_CLIENTS,
      verboseDiagnostics: YT_DLP_VERBOSE,
      poTokenProvider: { type: "bgutil-http", ready: potProviderReady },
      cookiesLoaded: Boolean(YT_DLP_COOKIES_PATH),
      capabilities: { trim: true, platformSources: ytDlpAvailable, platforms: [...ENABLED_PLATFORMS], formats: ["mp4", "webm", "mkv", "m4a", "mp3"] },
      limits: { maxSourceMb: MAX_SOURCE_MB, maxOutputMb: MAX_OUTPUT_MB, maxDurationSeconds: MAX_DURATION_SECONDS, maxConcurrentJobs: MAX_CONCURRENT_JOBS },
    });
    return;
  }
  if (!authorized(request)) { json(response, 401, { error: { code: "unauthorized", message: "Missing or invalid service token." } }); return; }

  try {
    if (url.pathname === "/v1/preview" && request.method === "GET") {
      const target = await guardUrl(url.searchParams.get("url"));
      const streamUrl = await resolvePreviewUrl(target);
      try { await proxyUpstream(streamUrl, request, response); } catch (e) { previewCache.delete(target.href); throw e; }
      return;
    }
    if (url.pathname === "/v1/stream-info" && request.method === "GET") {
      const target = await guardUrl(url.searchParams.get("url"));
      const optionId = String(url.searchParams.get("optionId") || "v-best").slice(0, 40);
      const info = await resolveStreamInfo(target, optionId);
      json(response, 200, { mode: info.mode, videoCodec: info.videoCodec, height: info.height });
      return;
    }
    if (url.pathname === "/v1/stream-proxy" && request.method === "GET") {
      const target = await guardUrl(url.searchParams.get("url"));
      const optionId = String(url.searchParams.get("optionId") || "v-best").slice(0, 40);
      const track = url.searchParams.get("track") === "audio" ? "audio" : "video";
      const info = await resolveStreamInfo(target, optionId);
      const streamUrl = track === "audio" && info.audioUrl ? info.audioUrl : info.videoUrl;
      await proxyUpstream(streamUrl, request, response);
      return;
    }
    if (url.pathname === "/v1/analyze" && request.method === "POST") {
      const body = await readBody(request);
      const target = await guardUrl(body.url);
      json(response, 200, { media: await analyze(target) });
      return;
    }
    if (url.pathname === "/v1/jobs" && request.method === "POST") {
      if (activeJobs >= MAX_CONCURRENT_JOBS) { json(response, 429, { error: { code: "service_busy", message: "The service is handling other jobs." } }); return; }
      const body = await readBody(request);
      const target = await guardUrl(body.url);
      const platform = platformOf(target.hostname);
      if (platform && !ENABLED_PLATFORMS.has(platform)) throw new HttpError(422, "platform_disabled", `${platform} extraction isn't enabled on this service.`);
      const optionId = String(body.optionId || "source").slice(0, 40);
      if (optionId !== "source" && !OPTION_PATTERN.test(optionId)) throw new HttpError(400, "invalid_option", "That download option isn't available.");
      let trim = null;
      if (body.trim && Number.isFinite(body.trim.start) && Number.isFinite(body.trim.end)) {
        const start = Math.max(0, Math.min(MAX_DURATION_SECONDS, Number(body.trim.start)));
        const end = Math.max(0, Math.min(MAX_DURATION_SECONDS, Number(body.trim.end)));
        if (end - start < 0.3) throw new HttpError(400, "invalid_trim", "That section is too short to cut.");
        trim = { start, end };
      }
      const dir = await mkdtemp(path.join(tmpdir(), "dropvideo-"));
      const job = { id: randomUUID(), status: "queued", stage: "Queued", progress: 5, createdAt: new Date().toISOString(), url: target.href, platform, optionId, trim, kind: optionId === "a-best" || (optionId === "source" && body.kind === "audio") ? "audio" : "video", dir, cancelled: false };
      jobs.set(job.id, job); scheduleCleanup(job); activeJobs += 1; processJob(job);
      json(response, 202, publicJob(job));
      return;
    }
    const jobMatch = /^\/v1\/jobs\/([a-zA-Z0-9-]{8,64})(\/file|\/cancel)?$/.exec(url.pathname);
    if (jobMatch) {
      const job = jobs.get(jobMatch[1]);
      if (!job) throw new HttpError(404, "not_found", "That job doesn't exist or has expired.");
      if (jobMatch[2] === "/file" && request.method === "GET") {
        if (job.status !== "complete" || !job.outputPath) throw new HttpError(409, "not_ready", "That file isn't ready yet.");
        if (!verifyDownload(job.id, url.searchParams.get("token"))) throw new HttpError(403, "invalid_token", "That download link has expired.");
        const info = await stat(job.outputPath);
        response.writeHead(200, { "content-type": job.contentType || "application/octet-stream", "content-length": info.size, "content-disposition": `attachment; filename="${job.fileName}"`, "cache-control": "no-store" });
        createReadStream(job.outputPath).pipe(response);
        return;
      }
      if ((jobMatch[2] === "/cancel" && (request.method === "POST" || request.method === "DELETE")) || (!jobMatch[2] && request.method === "DELETE")) {
        job.cancelled = true;
        if (job.status !== "complete") { job.status = "cancelled"; job.stage = "Cancelled"; }
        json(response, 200, publicJob(job));
        return;
      }
      if (!jobMatch[2] && request.method === "GET") { json(response, 200, publicJob(job)); return; }
    }
    json(response, 404, { error: { code: "not_found", message: "Unknown endpoint." } });
  } catch (error) {
    json(response, error instanceof HttpError ? error.status : 500, { error: { code: error?.code || "service_error", message: error?.message || "The service couldn't complete that request." } });
  }
});

try {
  const result = await runProcess("yt-dlp", ["--version"], { timeoutMs: 15000 });
  ytDlpAvailable = result.code === 0;
  ytDlpVersion = result.stdout.trim() || null;
} catch { ytDlpAvailable = false; }
const potReady = await startPotProvider();
console.log(`[dropvideo] bgutil HTTP PO Token provider ${potReady ? "ready" : "not ready"}`);
server.listen(PORT, "0.0.0.0", () => console.log(`[dropvideo] media service ${VERSION} listening on ${PORT} (yt-dlp: ${ytDlpAvailable ? "ready" : "missing"})`));
