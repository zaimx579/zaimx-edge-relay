/**
 * ZAIM X voice relay.
 * Microsoft's Edge read-aloud endpoint only accepts clients that look like the
 * Edge browser: a rotating Sec-MS-GEC token and a compressed WebSocket. Node's
 * ws client gets through; Android's HTTP stacks do not. The phone asks this
 * relay for a sentence and gets plain MP3 back.
 *   GET|POST /tts?text=...&voice=...   -> audio/mpeg
 *   GET /health                        -> {"ok":true,...}
 */
import http from "node:http";
import { WebSocket } from "ws";

const TRUSTED = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
const COPYRIGHT = "Copyright (C) Microsoft Corporation. All rights reserved.";
const WSS_BASE = "wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1";
const VERSION = "2-143.0.3650.75";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0";
const DEFAULT_VOICE = "ar-EG-ShakirNeural";
const ALLOWED = new Set(["ar-EG-ShakirNeural", "ar-EG-SalmaNeural"]);
const MAX_CHARS = 600;
const ATTEMPTS = 3;
const FIRST_AUDIO_TIMEOUT_MS = 9000;

const SWAP_FIRST = { w: 0xef0569fb, s: 0x76f50f34, p: 0xc3efea97 };
const SWAP_SECOND = { w: 0xc31713db, s: 0x1881ce3c, p: 0x35bd1ec9 };
const MIX_FIRST = [0xcf98b111, 0x87085b9f, 0x12ceb96d, 0x257e1d83];
const MIX_SECOND = [0xa27416f5, 0xd38396ff, 0x7c932b89, 0xbfa49f69];

const swapHalves = (v) => ((v << 16) | (v >>> 16)) >>> 0;
function swapTerm(word, key, m) {
  const sum = Math.imul(word, key) + Math.imul(swapHalves(word), m.w);
  const product = Math.imul(swapHalves(sum), m.s) >>> 0;
  return (Math.imul(swapHalves(product), m.p) + product) >>> 0;
}
function swapAndMultiply(v, ms) {
  for (const m of ms) v = Math.imul(swapHalves(v), m) >>> 0;
  return v;
}
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();

async function secMsGec() {
  let t = Date.now() / 1000;
  t += 11644473600;
  t -= t % 300;
  t *= 1e9 / 100;
  const message = new TextEncoder().encode(COPYRIGHT + String(Math.round(t)) + TRUSTED);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", message));
  const dv = new DataView(digest.buffer, digest.byteOffset, digest.byteLength);
  const firstKey = (dv.getUint32(0, true) | 1) >>> 0;
  const secondKey = (dv.getUint32(4, true) | 1) >>> 0;
  const padded = new Uint8Array(Math.ceil(message.length / 8) * 8);
  padded.set(message);
  const words = new DataView(padded.buffer);
  let swapSum = 0, lastSwap = 0, mix = 0, mixSum = 0;
  for (let o = 0; o < padded.length; o += 8) {
    const fw = words.getUint32(o, true);
    const sw = words.getUint32(o + 4, true);
    const firstSwap = swapTerm(fw, firstKey, SWAP_FIRST);
    lastSwap = swapTerm(sw, secondKey, SWAP_SECOND);
    swapSum = (swapSum + firstSwap + lastSwap) >>> 0;
    mix = swapAndMultiply(Math.imul(mix + fw, firstKey), MIX_FIRST);
    mixSum = (mixSum + mix) >>> 0;
    mix = swapAndMultiply(Math.imul(mix + sw, secondKey), MIX_SECOND);
    mixSum = (mixSum + mix) >>> 0;
  }
  const cs = new Uint8Array(8);
  const cv = new DataView(cs.buffer);
  cv.setUint32(0, lastSwap ^ mix, true);
  cv.setUint32(4, swapSum ^ mixSum, true);
  return hex(cs) + "-" + hex(digest);
}

const edgeDate = () => new Date().toUTCString().replace(/ GMT$/, " GMT+0000 (Coordinated Universal Time)");
const uid = () => crypto.randomUUID().replace(/-/g, "");
const xmlEscape = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

function once(text, voice) {
  return new Promise(async (resolve) => {
    const token = await secMsGec();
    const url = WSS_BASE + "?TrustedClientToken=" + TRUSTED + "&ConnectionId=" + uid() + "&Sec-MS-GEC=" + token + "&Sec-MS-GEC-Version=" + VERSION;
    const ws = new WebSocket(url, {
      perMessageDeflate: true,
      headers: {
        Pragma: "no-cache",
        "Cache-Control": "no-cache",
        Origin: "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold",
        "User-Agent": UA,
        Cookie: "muid=" + uid().toUpperCase() + ";",
      },
    });
    const chunks = [];
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      try { ws.close(); } catch (e) {}
      resolve(ok ? Buffer.concat(chunks) : null);
    };
    const timer = setTimeout(() => finish(false), FIRST_AUDIO_TIMEOUT_MS);
    ws.on("open", () => {
      ws.send("X-Timestamp:" + edgeDate() + "\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n" +
        JSON.stringify({ context: { synthesis: { audio: { metadataoptions: { sentenceBoundaryEnabled: "false", wordBoundaryEnabled: "false" }, outputFormat: "audio-24khz-48kbitrate-mono-mp3" } } } }) + "\r\n");
      ws.send("X-RequestId:" + uid() + "\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:" + edgeDate() + "Z\r\nPath:ssml\r\n\r\n" +
        "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'><voice name='" + voice + "'><prosody pitch='+0Hz' rate='+0%' volume='+0%'>" + xmlEscape(text) + "</prosody></voice></speak>");
    });
    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        const buf = Buffer.from(data);
        const headerLength = buf.readUInt16BE(0);
        if (buf.length > 2 + headerLength) chunks.push(buf.subarray(2 + headerLength));
      } else if (String(data).indexOf("Path:turn.end") >= 0) {
        clearTimeout(timer);
        finish(chunks.length > 0);
      }
    });
    ws.on("error", () => { clearTimeout(timer); finish(false); });
    ws.on("close", () => { clearTimeout(timer); finish(chunks.length > 0); });
  });
}

async function speak(text, voice) {
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    const audio = await once(text, voice);
    if (audio && audio.length) return audio;
    if (attempt < ATTEMPTS) await new Promise((r) => setTimeout(r, 1200 * attempt));
  }
  return null;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://" + (req.headers.host || "localhost"));
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("access-control-allow-headers", "content-type");
  if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }

  if (url.pathname === "/health") {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true, voice: DEFAULT_VOICE, alternate: "ar-EG-SalmaNeural" }));
    return;
  }

  if (url.pathname === "/tts") {
    let text = url.searchParams.get("text") || "";
    if (!text && req.method === "POST") {
      const body = await new Promise((resolve) => {
        let data = "";
        req.on("data", (c) => { data += c; if (data.length > 8192) req.destroy(); });
        req.on("end", () => resolve(data));
      });
      try { text = JSON.parse(body).text || ""; } catch (e) { text = ""; }
    }
    text = text.trim().slice(0, MAX_CHARS);
    if (!text) { res.writeHead(400, { "content-type": "application/json" }); res.end('{"error":"text_required"}'); return; }
    const asked = url.searchParams.get("voice");
    const voice = ALLOWED.has(asked) ? asked : DEFAULT_VOICE;
    const t0 = Date.now();
    const audio = await speak(text, voice);
    if (!audio) {
      res.writeHead(503, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "tts_unavailable", fallback: "text" }));
      return;
    }
    res.writeHead(200, {
      "content-type": "audio/mpeg",
      "content-length": audio.length,
      "cache-control": "no-store",
      "x-voice": voice,
      "x-ms": String(Date.now() - t0),
    });
    res.end(audio);
    return;
  }

  res.writeHead(404, { "content-type": "application/json" });
  res.end('{"error":"not_found"}');
});

const port = Number(process.env.PORT) || 8080;
server.listen(port, () => console.log("relay listening on " + port));
