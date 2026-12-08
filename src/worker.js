// ============================================================
// SUPER TV API - Cloudflare Worker
// HLS SOURCE HIDDEN PROXY
// GITHUB CHANNELS + CLOUDFLARE CACHE
// KV OPTIMIZED VERSION
// ============================================================

const DEFAULT_NEW_UA = "stvnew2026";
const DEFAULT_OLD_UA = "stv2026";
const DEFAULT_PROXY_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36";
const SERVER_SETTINGS_URL = "https://raw.githubusercontent.com/SUPERTV18/super-tv-worker/main/public/data/server-settings.json";
let SERVER_UA_SETTINGS_CACHE = null;
let SERVER_UA_SETTINGS_CACHE_TIME = 0;
const SERVER_UA_SETTINGS_TTL = 30 * 1000;

async function getServerUASettings() {
  const now = Date.now();
  if (SERVER_UA_SETTINGS_CACHE && now - SERVER_UA_SETTINGS_CACHE_TIME < SERVER_UA_SETTINGS_TTL) {
    return SERVER_UA_SETTINGS_CACHE;
  }
  try {
    const response = await fetch(SERVER_SETTINGS_URL, {
      headers: { "Accept": "application/json", "User-Agent": "SUPER-TV-Worker" },
      cf: { cacheTtl: 30, cacheEverything: true }
    });
    if (response.ok) {
      const data = await response.json();
      if (data && typeof data.newUA === "string" && typeof data.oldUA === "string" && typeof data.proxyUA === "string") {
        SERVER_UA_SETTINGS_CACHE = {
          newUA: data.newUA.trim() || DEFAULT_NEW_UA,
          oldUA: data.oldUA.trim() || DEFAULT_OLD_UA,
          proxyUA: data.proxyUA.trim() || DEFAULT_PROXY_UA
        };
        SERVER_UA_SETTINGS_CACHE_TIME = now;
        return SERVER_UA_SETTINGS_CACHE;
      }
    }
  } catch (e) {
    console.error("SERVER UA SETTINGS LOAD ERROR", e.message);
  }
  return { newUA: DEFAULT_NEW_UA, oldUA: DEFAULT_OLD_UA, proxyUA: DEFAULT_PROXY_UA };
}

async function saveServerUASettings(env, newUA, oldUA, proxyUA) {
  if (!env.GITHUB_TOKEN) throw new Error("يجب ضبط GITHUB_TOKEN في إعدادات Worker.");
  const apiUrl = "https://api.github.com/repos/SUPERTV18/super-tv-worker/contents/public/data/server-settings.json";
  const headers = {
    "Authorization": "Bearer " + env.GITHUB_TOKEN,
    "Accept": "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "SUPER-TV-Admin"
  };
  const currentResponse = await fetch(apiUrl, { headers });
  let current = null;
  if (currentResponse.status === 404) {
    current = null;
  } else {
    if (!currentResponse.ok) throw new Error("تعذر قراءة إعدادات السيرفر من GitHub: " + currentResponse.status);
    current = await currentResponse.json();
  }
  const content = JSON.stringify({ newUA, oldUA, proxyUA }, null, 2);
  const encoded = btoa(Array.from(new TextEncoder().encode(content), b => String.fromCharCode(b)).join(""));
  const body = {
    message: "Update server User-Agent settings",
    content: encoded,
    branch: "main"
  };
  if (current?.sha) body.sha = current.sha;
  const response = await fetch(apiUrl, { method: "PUT", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.message || ("GitHub save failed: " + response.status));
  SERVER_UA_SETTINGS_CACHE = { newUA, oldUA, proxyUA };
  SERVER_UA_SETTINGS_CACHE_TIME = Date.now();
  try { await caches.default.delete(new Request(SERVER_SETTINGS_URL)); } catch {}
  return { status: "ok", settings: SERVER_UA_SETTINGS_CACHE };
}

const FALLBACK_VIDEO =
  "https://github.com/himasabry/video/raw/refs/heads/main/master.m3u8";

const PROXY_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36";

// ============================================================
// GITHUB CHANNELS SOURCE
// ============================================================

const CHANNELS_GITHUB_URL =
  "https://raw.githubusercontent.com/SUPERTV18/super-tv-worker/main/public/data/channels.json";

// مدة Cloudflare Cache
const CHANNELS_CACHE_TTL = 10;

// مدة Memory Cache
const CHANNELS_MEMORY_TTL = 10 * 1000;

// ============================================================
// RATE LIMIT
// ============================================================

const PLAY_RATE_LIMIT = 30;
const PLAY_RATE_WINDOW = 60;

const INVALID_RATE_LIMIT = 15;
const INVALID_RATE_WINDOW = 60;

// ============================================================
// HLS TOKEN
// ============================================================

const HLS_TOKEN_TTL = 30 * 60 * 1000;

// ============================================================
// CHANNEL MEMORY CACHE
// ============================================================

let CHANNELS_MEMORY_CACHE = null;
let CHANNELS_MEMORY_CACHE_TIME = 0;

// ============================================================
// MEMORY RATE LIMIT
// ============================================================

const RATE_LIMIT_MEMORY = new Map();

// ============================================================
// MEMORY VIEWERS
// ============================================================

const VIEWERS_MEMORY = new Map();

// Recent diagnostic events are isolate-memory only: no KV writes.
const ADMIN_EVENT_LOGS = [];
const ADMIN_EVENT_LOG_LIMIT = 150;
function recordAdminEvent(event) {
  ADMIN_EVENT_LOGS.unshift({ time: new Date().toISOString(), ...event });
  if (ADMIN_EVENT_LOGS.length > ADMIN_EVENT_LOG_LIMIT) ADMIN_EVENT_LOGS.length = ADMIN_EVENT_LOG_LIMIT;
}

// ملخص التحويل للمصادر الاحتياطية (في ذاكرة الـ isolate فقط — بدون KV)
const FAILOVER_STATS = new Map();
function noteFailover(channel, id, trail, via, status, host) {
  const key = String(id);
  const s = FAILOVER_STATS.get(key) || { id: key, name: "", count: 0, backup: 0, backup2: 0, failedAll: 0, last: "", lastReason: "", lastVia: "", lastStatus: 0, lastHost: "" };
  s.name = String(channel && channel.name || s.name || "");
  s.count++;
  if (via === "backup2") s.backup2++; else s.backup++;
  const ok = status >= 200 && status < 400;
  if (!ok) s.failedAll++;
  s.last = new Date().toISOString();
  s.lastReason = trail.join(" ← ");
  s.lastVia = via;
  s.lastStatus = status;
  s.lastHost = host || "";
  FAILOVER_STATS.set(key, s);
  if (FAILOVER_STATS.size > 500) FAILOVER_STATS.delete(FAILOVER_STATS.keys().next().value);
  recordAdminEvent({
    type: "failover", channelId: key, channel: s.name, status, ok, host: host || "",
    message: "تحويل إلى " + (via === "backup2" ? "الاحتياطي الثالث" : "الاحتياطي") + " (" + trail.join(" ← ") + ")" + (ok ? "" : " — وفشل أيضًا")
  });
}

// ============================================================
// RESPONSE HELPERS
// ============================================================

function json(data, status = 200) {

  return new Response(
    JSON.stringify(data, null, 2),
    {
      status,

      headers: {
        "Content-Type":
          "application/json; charset=utf-8",

        "Access-Control-Allow-Origin":
          "*",

        "Cache-Control":
          "no-store"
      }
    }
  );

}

function text(
  body,
  status = 200,
  contentType = "text/plain; charset=utf-8"
) {

  return new Response(
    body,
    {
      status,

      headers: {
        "Content-Type":
          contentType,

        "Access-Control-Allow-Origin":
          "*",

        "Cache-Control":
          "no-store"
      }
    }
  );

}

// ============================================================
// GET CLIENT IP
// ============================================================

function getClientIP(request) {

  return (
    request.headers.get(
      "CF-Connecting-IP"
    ) ||
    request.headers.get(
      "X-Forwarded-For"
    ) ||
    "unknown"
  )
  .split(",")[0]
  .trim();

}

// ============================================================
// SHA256
// ============================================================

async function sha256(value) {

  const data =
    new TextEncoder().encode(
      value
    );

  const hash =
    await crypto.subtle.digest(
      "SHA-256",
      data
    );

  return Array.from(
    new Uint8Array(hash)
  )
  .map(
    b =>
      b
        .toString(16)
        .padStart(2, "0")
  )
  .join("");

}

// ============================================================
// BASE64URL ENCODE
// ============================================================

function base64UrlEncode(bytes) {

  let binary = "";

  for (
    const byte
    of bytes
  ) {

    binary +=
      String.fromCharCode(
        byte
      );

  }

  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");

}

// ============================================================
// BASE64URL DECODE
// ============================================================

function base64UrlDecode(value) {

  value =
    value
      .replace(/-/g, "+")
      .replace(/_/g, "/");

  while (
    value.length % 4
  ) {

    value += "=";

  }

  const binary =
    atob(value);

  const bytes =
    new Uint8Array(
      binary.length
    );

  for (
    let i = 0;
    i < binary.length;
    i++
  ) {

    bytes[i] =
      binary.charCodeAt(i);

  }

  return bytes;

}

// ============================================================
// HMAC KEY
// ============================================================

async function getCryptoKey(env) {

  if (!env.APP_SECRET) {

    throw new Error(
      "APP_SECRET is not configured"
    );

  }

  return crypto.subtle.importKey(
    "raw",

    new TextEncoder().encode(
      env.APP_SECRET
    ),

    {
      name: "HMAC",
      hash: "SHA-256"
    },

    false,

    [
      "sign",
      "verify"
    ]
  );

}

// ============================================================
// TOKEN V2 (AES-GCM) — يخفي رابط المصدر داخل التوكن
// TOKEN_V2=off في Variables يرجّع للتوكن القديم فورًا.
// مفتاح التشفير: TOKEN_ENC_SECRET (اختياري) وإلا APP_SECRET.
// ============================================================

async function getTokenAesKey(env, prev) {
  const secret = prev ? env.APP_SECRET_PREV : (env.TOKEN_ENC_SECRET || env.APP_SECRET);
  if (!secret) throw new Error("APP_SECRET is not configured");
  const raw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("stv-token-v2|" + secret));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function encryptTokenV2(env, payloadJson) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-GCM", iv }, await getTokenAesKey(env), new TextEncoder().encode(payloadJson)
  ));
  const all = new Uint8Array(iv.length + ct.length);
  all.set(iv); all.set(ct, iv.length);
  return "v2." + base64UrlEncode(all);
}

async function decryptTokenV2(env, token) {
  const all = base64UrlDecode(token.slice(3));
  if (all.length < 29) return null;
  const tryKey = async (prev) => JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: all.slice(0, 12) }, await getTokenAesKey(env, prev), all.slice(12)
  )));
  try { return await tryKey(false); }
  catch (e) {
    // أثناء تدوير المفتاح: التوكنات الصادرة بالمفتاح القديم تظل صالحة حتى تنتهي (30 دقيقة)
    if (env.APP_SECRET_PREV) return tryKey(true);
    throw e;
  }
}

// ============================================================
// CREATE HLS TOKEN
// ============================================================

async function createHLSToken(
  env,
  target,
  channelHeaders = {},
  channelId = ""
) {

  const expires =
    Date.now() +
    HLS_TOKEN_TTL;

  const payload =
    JSON.stringify({
      u: target,
      e: expires,
      h:
        normalizeChannelHeaders(
          channelHeaders
        ),
      c: String(channelId || "")
    });

  if (env.TOKEN_V2 !== "off") {
    return encryptTokenV2(env, payload);
  }

  const payloadBytes =
    new TextEncoder().encode(
      payload
    );

  const payload64 =
    base64UrlEncode(
      payloadBytes
    );

  const key =
    await getCryptoKey(
      env
    );

  const signature =
    await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(
        payload64
      )
    );

  const sig64 =
    base64UrlEncode(
      new Uint8Array(
        signature
      )
    );

  return (
    `${payload64}.${sig64}`
  );

}

// ============================================================
// VERIFY HLS TOKEN
// ============================================================

async function verifyHLSToken(
  env,
  token
) {

  try {

    if (!token) {
      return null;
    }

    let payload;

    if (token.startsWith("v2.")) {
      // التوكن الجديد: AES-GCM (يكشف أي تعديل تلقائيًا)
      payload = await decryptTokenV2(env, token);
    } else {
      // التوكن القديم (HMAC) — يُقبل للتوافق أثناء الانتقال
      const parts =
        token.split(".");

      if (
        parts.length !== 2
      ) {
        return null;
      }

      const [
        payload64,
        sig64
      ] = parts;

      const key =
        await getCryptoKey(
          env
        );

      const valid =
        await crypto.subtle.verify(
          "HMAC",
          key,
          base64UrlDecode(
            sig64
          ),
          new TextEncoder().encode(
            payload64
          )
        );

      if (!valid) {
        return null;
      }

      payload =
        JSON.parse(
          new TextDecoder().decode(
            base64UrlDecode(
              payload64
            )
          )
        );
    }

    if (
      !payload ||
      !payload.u ||
      !payload.e
    ) {

      return null;

    }

    if (
      Date.now() >
      Number(payload.e)
    ) {

      return null;

    }

    return {

      url:
        payload.u,

      expires:
        payload.e,

      headers:
        normalizeChannelHeaders(
          payload.h
        ),
      channelId: String(payload.c || "")
    };

  } catch (e) {

    console.error(
      "TOKEN VERIFY ERROR:",
      e
    );

    return null;

  }

}

// ============================================================
// MEMORY RATE LIMIT
// ============================================================

async function checkRateLimit(
  env,
  key,
  limit,
  windowSeconds
) {

  const now =
    Date.now();

  const storageKey =
    String(key);

  const old =
    RATE_LIMIT_MEMORY.get(
      storageKey
    );

  if (
    !old ||
    !old.resetAt ||
    old.resetAt <= now
  ) {

    RATE_LIMIT_MEMORY.set(
      storageKey,
      {
        count: 1,

        resetAt:
          now +
          windowSeconds * 1000
      }
    );

    return {

      allowed: true,

      remaining:
        Math.max(
          0,
          limit - 1
        )

    };

  }

  if (
    old.count >= limit
  ) {

    return {

      allowed: false,

      remaining: 0,

      retryAfter:
        Math.ceil(
          (
            old.resetAt -
            now
          ) / 1000
        )

    };

  }

  old.count += 1;

  RATE_LIMIT_MEMORY.set(
    storageKey,
    old
  );

  return {

    allowed: true,

    remaining:
      Math.max(
        0,
        limit -
        old.count
      )

  };

}

// ============================================================
// CLEAN MEMORY RATE LIMIT
// ============================================================

function cleanupRateLimitMemory() {

  const now =
    Date.now();

  for (
    const [
      key,
      value
    ]
    of RATE_LIMIT_MEMORY
  ) {

    if (
      !value ||
      value.resetAt <= now
    ) {

      RATE_LIMIT_MEMORY.delete(
        key
      );

    }

  }

  if (
    RATE_LIMIT_MEMORY.size >
    5000
  ) {

    RATE_LIMIT_MEMORY.clear();

  }

}

// ============================================================
// APP SECURITY
// ============================================================

async function checkAppSecurity(
  request,
  env
) {

  const uaSettings = await getServerUASettings();
  const ua =
    (
      request.headers.get(
        "User-Agent"
      ) || ""
    ).toLowerCase();

  const appKey =
    request.headers.get(
      "X-App-Key"
    ) || "";

  if (
    !ua.includes(
      uaSettings.newUA.toLowerCase()
    )
  ) {

    return {

      allowed: false,

      reason: "ua"

    };

  }

  if (!env.APP_SECRET) {

    console.error(
      "APP_SECRET is not configured"
    );

    return {

      allowed: false,

      reason: "server"

    };

  }

  if (
    appKey !== env.APP_SECRET &&
    !(env.APP_SECRET_PREV && appKey === env.APP_SECRET_PREV)
  ) {

    return {

      allowed: false,

      reason: "key"

    };

  }

  return {

    allowed: true

  };

}

// ============================================================
// ABUSE GUARD HELPERS
// ============================================================
// 1) الاتصال من شبكات استضافة/سحابة (AWS, OVH, Hetzner...) بدل شبكة موبايل
//    أو إنترنت منزلي — وده شكل أي سيرفر يعيد بث قنواتك.
// 2) نفس الـ IP يطلب عددًا كبيرًا من القنوات المختلفة خلال دقائق.
// يعمل في ذاكرة الـ isolate (بدون KV) فالأرقام تقريبية.
// المتغيرات (اختيارية):
//   ABUSE_GUARD = off | log | block     (الافتراضي log: يسجّل ولا يمنع)
//   MAX_CHANNELS_PER_IP = 4            (قنوات مختلفة خلال 5 دقائق)
//   ABUSE_ALLOW_ORGS = "اسم شبكة,اسم تاني" (استثناء شبكات معينة)
// ============================================================

const ABUSE_DC_RE = /amazon|aws|google cloud|googleusercontent|microsoft|azure|digitalocean|ovh|hetzner|linode|akamai|vultr|contabo|choopa|leaseweb|oracle|alibaba|tencent|m247|datacamp|scaleway|hostinger|hosting|datacenter|data center|vps|colocation|cloudflare|packet|psychz|quadranet|serverius|greenhost/i;
const ABUSE_IP_CHANNELS = new Map();
const ABUSE_WINDOW_MS = 5 * 60 * 1000;

function abuseMode(env) {
  const m = String(env.ABUSE_GUARD || "log").toLowerCase();
  return m === "off" || m === "block" ? m : "log";
}

function abuseCheck(request, env, ip, type) {
  if (abuseMode(env) === "off") return null;

  const uaRaw = String(request.headers.get("User-Agent") || "");
  const foreignUA = foreignPlayerInUA(uaRaw);
  if (foreignUA && /stvnew2026|stv2026|2026stv/i.test(uaRaw)) return { reason: "foreign-ua", detail: foreignUA + " | " + uaRaw.slice(0, 120) };

  const org = String(request.cf?.asOrganization || "");
  const allow = String(env.ABUSE_ALLOW_ORGS || "").split(",").map(x => x.trim().toLowerCase()).filter(Boolean);

  if (org && ABUSE_DC_RE.test(org) && !allow.some(x => org.toLowerCase().includes(x))) {
    return { reason: "datacenter", detail: org };
  }

  if (type === "play") {
    let id = "";
    try { id = new URL(request.url).searchParams.get("id") || ""; } catch {}
    if (id) {
      const now = Date.now();
      let m = ABUSE_IP_CHANNELS.get(ip);
      if (!m) { m = new Map(); ABUSE_IP_CHANNELS.set(ip, m); }
      m.set(id, now);
      for (const [k, t] of m) if (now - t > ABUSE_WINDOW_MS) m.delete(k);
      if (ABUSE_IP_CHANNELS.size > 5000) ABUSE_IP_CHANNELS.clear();
      const limit = Number(env.MAX_CHANNELS_PER_IP) || 4;
      if (m.size > limit) return { reason: "many-channels", detail: m.size + " قنوات خلال 5 دقائق" };
    }
  }

  return null;
}

// ============================================================
// SECURITY GUARD
// ============================================================

async function securityGuard(
  request,
  env,
  type = "play"
) {

  const ip =
    getClientIP(
      request
    );

  const security =
    await checkAppSecurity(
      request,
      env
    );

  // ==========================================================
  // INVALID REQUEST
  // ==========================================================

  if (
    !security.allowed
  ) {

    console.warn(
      "APP_SECURITY_DENIED",
      {
        reason:
          security.reason ||
          "unknown"
      }
    );

    const ipHash =
      await sha256(
        ip
      );

    const invalidLimit =
      await checkRateLimit(
        env,
        `invalid:${ipHash}`,
        INVALID_RATE_LIMIT,
        INVALID_RATE_WINDOW
      );

    if (
      !invalidLimit.allowed
    ) {

      return {

        allowed: false,

        response:
          new Response(
            "Too Many Requests",
            {
              status: 429,

              headers: {

                "Content-Type":
                  "text/plain; charset=utf-8",

                "Retry-After":
                  String(
                    invalidLimit.retryAfter ||
                    INVALID_RATE_WINDOW
                  ),

                "Cache-Control":
                  "no-store"

              }
            }
          )

      };

    }

    return {

      allowed: false,

      response:
        text(
          "Forbidden",
          403
        )

    };

  }

  // ==========================================================
  // PLAY RATE LIMIT
  // ==========================================================

  if (
    type === "play"
  ) {

    const appKey =
      request.headers.get(
        "X-App-Key"
      ) || "";

    const combined =
      `${ip}:${appKey}`;

    const keyHash =
      await sha256(
        combined
      );

    const rate =
      await checkRateLimit(
        env,
        `play:${keyHash}`,
        PLAY_RATE_LIMIT,
        PLAY_RATE_WINDOW
      );

    if (
      !rate.allowed
    ) {

      return {

        allowed: false,

        response:
          new Response(
            "Too Many Requests",
            {
              status: 429,

              headers: {

                "Content-Type":
                  "text/plain; charset=utf-8",

                "Retry-After":
                  String(
                    rate.retryAfter ||
                    PLAY_RATE_WINDOW
                  ),

                "Cache-Control":
                  "no-store"

              }
            }
          )

      };

    }

  }

  // ==========================================================
  // ABUSE GUARD (كشف إعادة البث / السيرفرات المقلِّدة)
  // ABUSE_GUARD = off | log (الافتراضي) | block
  // ==========================================================

  const abuse = abuseCheck(request, env, ip, type);

  if (abuse) {

    recordAdminEvent({
      type: "abuse",
      reason: abuse.reason,
      detail: abuse.detail,
      ip,
      org: request.cf?.asOrganization || "",
      country: request.cf?.country || "",
      host: request.cf?.asOrganization || ip,
      status: abuseMode(env) === "block" ? "محظور" : "تسجيل",
      message: (abuse.reason === "datacenter" ? "اتصال من شبكة استضافة: " : abuse.reason === "foreign-ua" ? "مشغّل غريب يستخدم UA تطبيقك: " : "قنوات كثيرة من نفس الـ IP: ") + abuse.detail + " | IP " + ip
    });

    console.warn("ABUSE_GUARD", JSON.stringify({ reason: abuse.reason, detail: abuse.detail, mode: abuseMode(env) }));

    if (abuseMode(env) === "block") {

      return {
        allowed: false,
        response: text("Forbidden", 403)
      };

    }

  }

  return {

    allowed: true

  };

}

// ============================================================
// LOAD CHANNELS FROM GITHUB
// ============================================================
//
// المصدر الأساسي:
//
// GitHub Raw
//
// https://raw.githubusercontent.com/
// SUPERTV18/super-tv-worker/main/public/data/channels.json
//
// لا يستخدم KV.
// ============================================================

async function loadChannels(env) {

  const now =
    Date.now();

  // ==========================================================
  // 1. MEMORY CACHE
  // ==========================================================

  if (
    CHANNELS_MEMORY_CACHE &&
    (
      now -
      CHANNELS_MEMORY_CACHE_TIME
    ) <
    CHANNELS_MEMORY_TTL
  ) {

    return CHANNELS_MEMORY_CACHE;

  }

  // ==========================================================
  // 2. CLOUDFLARE CACHE
  // ==========================================================

  try {

    const githubRequest =
      new Request(
        CHANNELS_GITHUB_URL,
        {
          method: "GET",

          headers: {
            "Accept":
              "application/json",

            "User-Agent":
              "SUPER-TV-Worker"
          }
        }
      );

    // --------------------------------------------------------
    // Cloudflare Cache
    // --------------------------------------------------------

    const cachedResponse =
      await caches.default.match(
        githubRequest
      );

    if (
      cachedResponse
    ) {

      try {

        const data =
          await cachedResponse.json();

        if (
          data &&
          typeof data === "object"
        ) {

          CHANNELS_MEMORY_CACHE =
            data;

          CHANNELS_MEMORY_CACHE_TIME =
            now;

          return data;

        }

      } catch (e) {

        console.error(
          "CACHED CHANNELS JSON ERROR:",
          e
        );

      }

    }

    // ========================================================
    // 3. GITHUB FETCH
    // ========================================================

    const response =
      await fetch(
        githubRequest,
        {
          redirect:
            "follow",

          cf: {
            cacheEverything:
              true,

            cacheTtl:
              CHANNELS_CACHE_TTL
          }
        }
      );

    if (
      !response.ok
    ) {

      throw new Error(
        `GitHub returned HTTP ${response.status}`
      );

    }

    const data =
      await response.json();

    if (
      !data ||
      typeof data !== "object"
    ) {

      throw new Error(
        "Invalid channels.json format"
      );

    }

    // ========================================================
    // SAVE TO MEMORY
    // ========================================================

    CHANNELS_MEMORY_CACHE =
      data;

    CHANNELS_MEMORY_CACHE_TIME =
      now;

    // ========================================================
    // SAVE TO CLOUDFLARE CACHE
    // ========================================================

    try {

      const cacheResponse =
        new Response(
          JSON.stringify(data),
          {
            status: 200,

            headers: {
              "Content-Type":
                "application/json",

              "Cache-Control":
                `public, max-age=${CHANNELS_CACHE_TTL}`
            }
          }
        );

      await caches.default.put(
        githubRequest,
        cacheResponse
      );

    } catch (cacheError) {

      console.error(
        "CHANNELS CACHE PUT ERROR:",
        cacheError
      );

    }

    return data;

  } catch (e) {

    console.error(
      "GITHUB CHANNELS ERROR:",
      e
    );

    // ========================================================
    // 4. STALE MEMORY FALLBACK
    // ========================================================
    //
    // إذا فشل GitHub وكان Worker لديه نسخة قديمة
    // يتم استخدامها بدل إيقاف القنوات.
    // ========================================================

    if (
      CHANNELS_MEMORY_CACHE
    ) {

      console.warn(
        "USING STALE MEMORY CHANNELS CACHE"
      );

      return CHANNELS_MEMORY_CACHE;

    }

    throw new Error(
      "channels.json could not be loaded from GitHub"
    );

  }

}

// ============================================================
// CHANNELS API
// ============================================================

async function channelsApi(
  request,
  env
) {

  try {

    const data =
      await loadChannels(
        env
      );

    return json(
      data
    );

  } catch (e) {

    console.error(
      "CHANNELS ERROR:",
      e
    );

    return json(
      {
        error:
          e.message
      },
      500
    );

  }

}

// ============================================================
// ALLOWED CHANNEL HEADERS
// ============================================================

const ALLOWED_CHANNEL_HEADERS =
  new Set([
    "user-agent",
    "referer",
    "origin"
  ]);

// ============================================================
// NORMALIZE CHANNEL HEADERS
// ============================================================

function normalizeChannelHeaders(
  value
) {

  const result = {};

  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value)
  ) {

    return result;

  }

  for (
    const [
      name,
      rawValue
    ]
    of Object.entries(value)
  ) {

    const normalizedName =
      name.toLowerCase();

    if (
      !ALLOWED_CHANNEL_HEADERS.has(
        normalizedName
      )
    ) {

      continue;

    }

    if (
      typeof rawValue !==
      "string" ||
      !rawValue.trim()
    ) {

      continue;

    }

    result[
      normalizedName
    ] =
      rawValue.trim();

  }

  return result;

}

// ============================================================
// GET UPSTREAM HEADERS
// ============================================================

function getUpstreamHeaders(
  target,
  channelHeaders = {},
  proxyUA = DEFAULT_PROXY_UA
) {

  const headers = {

    "User-Agent":
      (proxyUA || DEFAULT_PROXY_UA)

  };

  try {

    const parsed =
      new URL(
        target
      );

    if (
      parsed.hostname
        .toLowerCase()
        .includes(
          "ostora"
        )
    ) {

      headers.Referer =
        "https://ostora.pages.dev/";

    }

  } catch {}

  for (
    const [
      name,
      value
    ]
    of Object.entries(
      normalizeChannelHeaders(
        channelHeaders
      )
    )
  ) {

    const canonicalName =
      name
        .split("-")
        .map(
          part =>
            part.charAt(0)
              .toUpperCase() +
            part.slice(1)
        )
        .join("-");

    headers[
      canonicalName
    ] =
      value;

  }

  return headers;

}

// ============================================================
// FETCH UPSTREAM
// ============================================================

async function fetchUpstream(
  target,
  request,
  channelHeaders = {},
  proxyUA = DEFAULT_PROXY_UA
) {

  const headers =
    getUpstreamHeaders(
      target,
      channelHeaders,
      proxyUA
    );

  const range =
    request.headers.get(
      "Range"
    );

  if (range) {

    headers.Range =
      range;

  }

  return fetch(
    target,
    {

      method:
        request.method ===
        "HEAD"
          ? "HEAD"
          : "GET",

      redirect:
        "follow",

      headers

    }
  );

}

// ============================================================
// IS M3U8
// ============================================================

function isProbablyM3U8(
  url,
  contentType = ""
) {

  const lowerUrl =
    url.toLowerCase();

  const lowerType =
    contentType.toLowerCase();

  return (

    lowerType.includes(
      "mpegurl"
    ) ||

    lowerType.includes(
      "vnd.apple.mpegurl"
    ) ||

    lowerUrl.includes(
      ".m3u8"
    )

  );

}

// ============================================================
// REWRITE HLS MANIFEST
// ============================================================

async function rewriteHLSManifest(
  env,
  body,
  sourceUrl,
  workerOrigin,
  channelHeaders = {},
  proxyPath = "/api/hls",
  segmentProxyBase = "",
  preserveDirectSegmentUrls = false,
  preserveSoloDirectSegmentUrls = false,
  channelId = ""
) {

  const lines =
    body.split(
      /\r?\n/
    );

  const output = [];

  for (
    let line
    of lines
  ) {

    const original =
      line.trim();

    if (
      original.startsWith("#")
    ) {

      line =
        await rewriteURIAttributes(
          env,
          line,
          sourceUrl,
          workerOrigin,
          channelHeaders,
          proxyPath,
          segmentProxyBase,
          channelId
        );

      output.push(
        line
      );

      continue;

    }

    if (!original) {

      output.push(
        line
      );

      continue;

    }

    try {

      const absolute =
        new URL(
          original,
          sourceUrl
        ).toString();

      // Channel 25: keep absolute 37.49.x.x TS segment URLs direct.
      // Cloudflare Worker egress to these IPs is rejected (HTTP 403 / error 1003),
      // while the source playlist and segments are reachable by client players.
      // URI attributes (keys/maps) remain proxied by rewriteURIAttributes above.
      const absoluteUrl = new URL(absolute);
rls &&
        absoluteUrl.protocol === "http:" &&
        /^37\.49\.\d+\.\d+$/.test(absoluteUrl.hostname)
      ) {
        output.push(absolute);
        continue;
      }

      let fetchTarget = absolute;
      if (segmentProxyBase) {
        const proxied = new URL(segmentProxyBase);
        proxied.searchParams.set("url", absolute);
        fetchTarget = proxied.toString();
      }

      const token =
        await createHLSToken(
          env,
          fetchTarget,
          channelHeaders,
          channelId
        );

      output.push(
        `${workerOrigin}${proxyPath}?token=${encodeURIComponent(token)}`
      );

    } catch {

      output.push(
        line
      );

    }

  }

  return output.join(
    "\n"
  );

}

// ============================================================
// REWRITE URI ATTRIBUTES
// ============================================================

async function rewriteURIAttributes(
  env,
  line,
  sourceUrl,
  workerOrigin,
  channelHeaders = {},
  proxyPath = "/api/hls",
  segmentProxyBase = "",
  channelId = ""
) {

  const regex =
    /URI="([^"]+)"/gi;

  const matches =
    [
      ...line.matchAll(
        regex
      )
    ];

  if (
    !matches.length
  ) {

    return line;

  }

  let result =
    line;

  for (
    let i =
      matches.length - 1;
    i >= 0;
    i--
  ) {

    const match =
      matches[i];

    const originalUri =
      match[1];

    try {

      const absolute =
        new URL(
          originalUri,
          sourceUrl
        ).toString();

      let fetchTarget = absolute;
      if (segmentProxyBase) {
        const proxied = new URL(segmentProxyBase);
        proxied.searchParams.set("url", absolute);
        fetchTarget = proxied.toString();
      }

      const token =
        await createHLSToken(
          env,
          fetchTarget,
          channelHeaders,
          channelId
        );

      const replacement =
        `${workerOrigin}${proxyPath}?token=${encodeURIComponent(token)}`;

      result =
        result.slice(
          0,
          match.index + 5
        ) +
        replacement +
        result.slice(
          match.index +
          5 +
          originalUri.length
        );

    } catch {}

  }

  return result;

}


// ============================================================
// LOW-COST VIEWER TRACKING (isolate-local request coalescing)
// ============================================================
// HLS clients request many playlists/segments. Reuse a successful
// tracker result briefly so each segment does not call the Durable Object.
const viewerRequestCache = new Map();
const VIEWER_TRACKER_CACHE_MS = 60000;

async function trackViewerRequest(env, request, channelId = "") {
  if (!env.TRACKER) return false;
  const ip = getClientIP(request);
  const ua = request.headers.get("User-Agent") || "";
  const sessionHash = await sha256(ip + "|" + ua);
  const now = Date.now();
  const cached = viewerRequestCache.get(sessionHash);

  // A channel change must be recorded immediately; ordinary HLS segments
  // reuse the last successful check for up to 60 seconds.
  if (cached && now - cached.at < VIEWER_TRACKER_CACHE_MS &&
      (!channelId || channelId === cached.channelId)) {
    return cached.blocked === true;
  }

  const stub = env.TRACKER.get(env.TRACKER.idFromName("global-viewers"));
  const response = await stub.fetch("https://viewer-tracker/heartbeat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      sessionId: sessionHash,
      ip,
      ua,
      channelId: channelId ? String(channelId) : "",
      firstName: "",
      country: request.cf?.country || "",
      city: request.cf?.city || "",
      org: request.cf?.asOrganization || "",
      now
    })
  });

  if (response.status === 403) return true;
  if (response.ok) {
    viewerRequestCache.set(sessionHash, {
      at: now,
      channelId: channelId ? String(channelId) : (cached?.channelId || "")
    });
    if (viewerRequestCache.size > 5000) {
      for (const [key, value] of viewerRequestCache) {
        if (now - value.at > VIEWER_TRACKER_CACHE_MS * 2) viewerRequestCache.delete(key);
        if (viewerRequestCache.size <= 4000) break;
      }
    }
  }
  return false;
}

// ============================================================
// HLS ENTRY POINT
// ============================================================

async function hlsApi(
  request,
  env,
  url
) {

  const security =
    await securityGuard(
      request,
      env,
      "proxy"
    );

  if (
    !security.allowed
  ) {

    return security.response;

  }

  const token =
    url.searchParams.get(
      "token"
    );

  if (!token) {

    return text(
      "Missing token",
      400
    );

  }

  const decoded =
    await verifyHLSToken(
      env,
      token
    );

  if (!decoded) {

    return text(
      "Invalid or expired token",
      403
    );

  }

  // One coalesced Durable Object call handles both block checking and heartbeat.
  // The short isolate-local cache prevents a DO request for every HLS segment.
  try {
    if (await trackViewerRequest(env, request)) {
      return text("هذا الجهاز محظور من تشغيل البث", 403);
    }
  } catch (viewerError) {
    // Tracking failures must never interrupt playback.
    console.warn("VIEWER_TRACKING_ERROR", String(viewerError.message || viewerError));
  }

  const target =
    decoded.url;

  let targetUrl;

  try {

    targetUrl =
      new URL(
        target
      );

    if (
      targetUrl.protocol !==
        "http:" &&
      targetUrl.protocol !==
        "https:"
    ) {

      return text(
        "Invalid upstream protocol",
        400
      );

    }

  } catch (urlError) {

    if (decoded.channelId === "24") {
      console.warn("HLS24_INVALID_TARGET", JSON.stringify({
        reason: String(urlError.message || urlError).slice(0, 100),
        targetLength: String(target || "").length
      }));
    }

    return text(
      "Invalid upstream URL",
      400
    );

  }

  if (decoded.channelId === "24") {
    console.log("HLS24_REQUEST", JSON.stringify({
      host: targetUrl.hostname,
      pathType: /\.m3u8?(?:$|\/)/i.test(targetUrl.pathname) ? "playlist" :
        /\.(?:ts|m4s|mp4|aac|key)(?:$|\/)/i.test(targetUrl.pathname) ? "media_or_key" : "other",
      rangeRequested: Boolean(request.headers.get("Range")),
      method: request.method
    }));
  }

  try {

    const uaSettings = await getServerUASettings();
    const upstream =
      await fetchUpstream(
        targetUrl.toString(),
        request,
        decoded.headers,
        uaSettings.proxyUA
      );

    const contentType =
      upstream.headers.get(
        "content-type"
      ) || "";

    // Safe diagnostics for failed HLS requests; never log full URLs or tokens.
    if (!upstream.ok) {
      const failureDetails = {
        status: upstream.status,
        host: targetUrl.hostname,
        contentType: contentType.slice(0, 100),
        rangeRequested: Boolean(request.headers.get("Range"))
      };

      // ALWAN segment diagnostics: inspect only a short cloned error body and
      // non-sensitive response metadata. The original upstream body is untouched.
      if (upstream.status === 403 && /^37\.49\.\d+\.\d+$/.test(targetUrl.hostname)) {
        try {
          const hint = (await upstream.clone().text())
            .replace(/<[^>]*>/g, " ")
            .replace(/https?:\/\/[^\s"'<>]+/gi, "[url]")
            .replace(/[^\x20-\x7E\r\n\t]/g, " ")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 160);
          failureDetails.bodyHint = hint;
        } catch {
          failureDetails.bodyHint = "unavailable";
        }
        failureDetails.server = upstream.headers.get("server") || "";
        failureDetails.authChallenge = upstream.headers.get("www-authenticate") || "";
        failureDetails.hasSetCookie = upstream.headers.has("set-cookie");
        failureDetails.finalHost = (() => {
          try { return new URL(upstream.url || targetUrl.toString()).hostname; }
          catch { return ""; }
        })();
      }

      console.warn("HLS_UPSTREAM_FAILURE", JSON.stringify(failureDetails));
      if (decoded.channelId === "24") {
        console.warn("HLS24_UPSTREAM_FAILURE", JSON.stringify(failureDetails));
      }
    }

    // Some providers serve nested HLS playlists through .css URLs.
    // Inspect the response body before deciding to stream it as binary.
    let isHLSManifest =
      isProbablyM3U8(
        upstream.url || targetUrl.toString(),
        contentType
      );

    let detectedManifestBody = null;

    if (!isHLSManifest) {
      const finalUrl = upstream.url || targetUrl.toString();
      let looksLikePlaylist = false;

      try {
        const finalParsed = new URL(finalUrl);
        const requestedParsed = new URL(targetUrl.toString());

        looksLikePlaylist =
          /\.css$/i.test(finalParsed.pathname) ||
          /\.css$/i.test(requestedParsed.pathname) ||
          finalParsed.hostname.toLowerCase().includes("majedcss.site");
      } catch {}

      if (looksLikePlaylist) {
        const candidateBody = await upstream.clone().text();
        const trimmedBody = candidateBody.replace(/^\uFEFF/, "").trimStart();

        if (trimmedBody.startsWith("#EXTM3U")) {
          isHLSManifest = true;
          detectedManifestBody = candidateBody;
        }
      }
    }

    if (isHLSManifest) {

      const body =
        detectedManifestBody !== null
          ? detectedManifestBody
          : await upstream.text();

      const rewritten =
        await rewriteHLSManifest(
          env,
          body,
          upstream.url || targetUrl.toString(),
          url.origin,
          decoded.headers,
          "/api/hls",
          "",
          false,
          decoded.channelId
        );

      console.log(
        "HLS_UPSTREAM_OK",
        JSON.stringify({
          status: upstream.status,
          requestedHost: targetUrl.hostname,
          finalHost: (() => { try { return new URL(upstream.url || targetUrl.toString()).hostname; } catch { return ""; } })(),
          contentType: contentType.slice(0, 100),
          contentLength: upstream.headers.get("content-length") || "",
          kind: "manifest",
          lines: body.split(/\r?\n/).length,
          hasStreamInf: body.includes("#EXT-X-STREAM-INF"),
          hasExtInf: body.includes("#EXTINF"),
          rewrittenLines: rewritten.split(/\r?\n/).filter(line => line.includes("/api/hls?token=")).length
        })
      );

      return new Response(
        rewritten,
        {

          status:
            upstream.status,

          headers: {

            "Content-Type":
              "application/vnd.apple.mpegurl",

            "Access-Control-Allow-Origin":
              "*",

            "Cache-Control":
              "no-store",

            "X-Content-Type-Options":
              "nosniff"

          }

        }
      );

    }

    const headers =
      new Headers();

    if (contentType) {

      headers.set(
        "Content-Type",
        contentType
      );

    }

    const contentLength =
      upstream.headers.get(
        "Content-Length"
      );

    if (contentLength) {

      headers.set(
        "Content-Length",
        contentLength
      );

    }

    const contentRange =
      upstream.headers.get(
        "Content-Range"
      );

    if (contentRange) {

      headers.set(
        "Content-Range",
        contentRange
      );

    }

    const acceptRanges =
      upstream.headers.get(
        "Accept-Ranges"
      );

    if (acceptRanges) {

      headers.set(
        "Accept-Ranges",
        acceptRanges
      );

    }

    headers.set(
      "Access-Control-Allow-Origin",
      "*"
    );

    headers.set(
      "Cache-Control",
      "no-store"
    );

    if (decoded.channelId === "24") {
      console.log("HLS24_MANIFEST_OK", JSON.stringify({
        status: upstream.status,
        host: targetUrl.hostname,
        finalHost: (() => { try { return new URL(upstream.url || targetUrl.toString()).hostname; } catch { return ""; } })(),
        lines: body.split(/\r?\n/).length,
        hasStreamInf: body.includes("#EXT-X-STREAM-INF"),
        hasExtInf: body.includes("#EXTINF"),
        rewrittenLines: rewritten.split(/\r?\n/).filter(line => line.includes("/api/hls?token=")).length
      }));
    }

    if (decoded.channelId === "24") {
      console.log("HLS24_MEDIA_OK", JSON.stringify({
        status: upstream.status,
        host: targetUrl.hostname,
        finalHost: (() => { try { return new URL(upstream.url || targetUrl.toString()).hostname; } catch { return ""; } })(),
        contentType: contentType.slice(0, 100),
        contentLength: contentLength || "",
        rangeRequested: Boolean(request.headers.get("Range"))
      }));
    }

    console.log(
      "HLS_UPSTREAM_OK",
      JSON.stringify({
        status: upstream.status,
        requestedHost: targetUrl.hostname,
        finalHost: (() => { try { return new URL(upstream.url || targetUrl.toString()).hostname; } catch { return ""; } })(),
        contentType: contentType.slice(0, 100),
        contentLength: contentLength || "",
        contentRange: contentRange || "",
        rangeRequested: Boolean(request.headers.get("Range")),
        kind: "media"
      })
    );

    return new Response(
      upstream.body,
      {

        status:
          upstream.status,

        headers

      }
    );

  } catch (e) {

    console.error(
      "HLS PROXY ERROR:",
      e
    );

    return text(
      "HLS Proxy Error",
      500
    );

  }

}

// ============================================================
// PLAY M3U8
// ============================================================

async function playApi(
  request,
  env,
  url,
  forceRaw = false
) {

  try {

    const id =
      url.searchParams.get(
        "id"
      );

    if (!id) {

      return text(
        "Missing id",
        400
      );

    }

    // ========================================================
    // OLD UA
    // ========================================================

    const uaSettings = await getServerUASettings();
    const ua =
      request.headers.get(
        "User-Agent"
      ) || "";

    const lowerUA =
      ua.toLowerCase();

    if (
      lowerUA.includes(
        uaSettings.oldUA.toLowerCase()
      ) ||
      lowerUA.includes(
        "superlivetv"
      )
    ) {

      return Response.redirect(
        FALLBACK_VIDEO,
        302
      );

    }

    // ========================================================
    // SECURITY
    // ========================================================

    const security =
      await securityGuard(
        request,
        env,
        "play"
      );

    if (
      !security.allowed
    ) {

      return security.response;

    }

    // One Durable Object request now checks block status and creates/updates
    // the viewer session together. Tracking errors remain non-blocking for playback.
    try {
      if (await trackViewerRequest(env, request, String(id))) {
        return text("هذا الجهاز محظور من تشغيل البث", 403);
      }
    } catch (viewerError) {
      console.warn("VIEWER_TRACKING_ERROR", String(viewerError.message || viewerError));
    }

    // ========================================================
    // VIEWER
    // ========================================================

    incrementViewer(id);

    // ========================================================
    // ADMIN API
    // ========================================================

    if (url.pathname.startsWith("/api/admin/")) {
      return adminApi(request, env, url);
    }

    // ========================================================
    // CHANNELS
    // ========================================================

    const data =
      await loadChannels(
        env
      );

    let channel =
      null;

    for (
      const group
      of Object.values(
        data
      )
    ) {

      if (
        !Array.isArray(
          group
        )
      ) {

        continue;

      }

      const found =
        group.find(
          ch =>
            String(
              ch.id
            ) ===
            String(
              id
            )
        );

      if (found) {

        channel =
          found;

        break;

      }

    }

    if (!channel) {

      return text(
        "Channel not found",
        404
      );

    }

    if (!channel.url) {

      return text(
        "Channel URL missing",
        404
      );

    }

    // ========================================================
    // SOURCE
    // ========================================================

    let cleanUrl =
      channel.url.split(
        "#"
      )[0];

    // ========================================================
    // CHANNEL HEADERS
    // ========================================================

    let channelHeaders =
      normalizeChannelHeaders(
        channel.headers
      );

    let headers =
      getUpstreamHeaders(
        cleanUrl,
        channelHeaders
      );

    const backupUrl =
      String(channel.backupUrl || "").trim().split("#")[0];
    const backupEnabled =
      !!backupUrl &&
      channel.backupEnabled !== false &&
      backupUrl !== cleanUrl;

    const primaryUrlOrig = cleanUrl;
    const backup2Url =
      String(channel.backup2Url || "").trim().split("#")[0];
    const backup2Enabled =
      !!backup2Url &&
      channel.backup2Enabled !== false &&
      backup2Url !== primaryUrlOrig &&
      backup2Url !== backupUrl;

    let response = null;
    let usingBackup = false;
    let usedThird = false;
    const trail = [];

    // ========================================================
    // FETCH PRIMARY; FALL BACK ONLY ON REQUEST/HTTP FAILURE
    // A new playback request always retries primary first, so
    // recovery needs no KV state and no player URL changes.
    // ========================================================

    try {
      if (String(id) === "b8_FHD") {
        // Inspect only this test channel's first redirect without logging
        // signed URLs, query strings, cookies, or other sensitive values.
        response = await fetch(cleanUrl, {
          redirect: "manual",
          headers
        });
        const redirectStatus = response.status;
        const redirectLocation = response.headers.get("location") || "";
        const hasSetCookie = !!response.headers.get("set-cookie");
        if (redirectStatus >= 300 && redirectStatus < 400 && redirectLocation) {
          let redirectHost = "";
          let redirectProtocol = "";
          try {
            const redirectUrl = new URL(redirectLocation, cleanUrl);
            redirectHost = redirectUrl.hostname;
            redirectProtocol = redirectUrl.protocol;
          } catch {}
          console.log("PLAY_REDIRECT_DIAGNOSTIC", JSON.stringify({
            channelId: String(id),
            redirectStatus,
            redirectHost,
            redirectProtocol,
            hasSetCookie
          }));
          try { await response.body?.cancel(); } catch {}
          response = await fetch(new URL(redirectLocation, cleanUrl).href, {
            redirect: "follow",
            headers
          });
        } else {
          console.log("PLAY_REDIRECT_DIAGNOSTIC", JSON.stringify({
            channelId: String(id),
            redirectStatus,
            hasLocation: !!redirectLocation,
            hasSetCookie
          }));
        }
      } else {
        response = await fetch(cleanUrl, {
          redirect: "follow",
          headers
        });
      }
    } catch (primaryError) {
      if (!backupEnabled && !backup2Enabled) throw primaryError;
      response = null;
      if (backupEnabled) {
      usingBackup = true;
      cleanUrl = backupUrl;
      channelHeaders = normalizeChannelHeaders({
        ...(channel.headers && typeof channel.headers === "object" ? channel.headers : {}),
        ...(channel.backupHeaders && typeof channel.backupHeaders === "object" ? channel.backupHeaders : {})
      });
      headers = getUpstreamHeaders(cleanUrl, channelHeaders);
      trail.push("primary_network_error");
      console.warn("PLAY_FAILOVER", JSON.stringify({
        channelId: String(id),
        reason: "primary_network_error",
        backupHost: (() => { try { return new URL(cleanUrl).hostname; } catch { return ""; } })()
      }));
      try {
        response = await fetch(cleanUrl, {
          redirect: "follow",
          headers
        });
      } catch (backupError) {
        if (!backup2Enabled) throw backupError;
        response = null;
      }
      }
    }

    if (response && !response.ok && backupEnabled && !usingBackup) {
      const primaryStatus = response.status;
      try { if (response.body) await response.body.cancel(); } catch {}
      usingBackup = true;
      cleanUrl = backupUrl;
      channelHeaders = normalizeChannelHeaders({
        ...(channel.headers && typeof channel.headers === "object" ? channel.headers : {}),
        ...(channel.backupHeaders && typeof channel.backupHeaders === "object" ? channel.backupHeaders : {})
      });
      headers = getUpstreamHeaders(cleanUrl, channelHeaders);
      trail.push("primary_http_error");
      console.warn("PLAY_FAILOVER", JSON.stringify({
        channelId: String(id),
        reason: "primary_http_error",
        primaryStatus,
        backupHost: (() => { try { return new URL(cleanUrl).hostname; } catch { return ""; } })()
      }));
      try {
        response = await fetch(cleanUrl, {
          redirect: "follow",
          headers
        });
      } catch (backupError) {
        if (!backup2Enabled) throw backupError;
        response = null;
      }
    }

    // ALWAN 1 (channel 24) uses a PHP entry point. Some PHP endpoints
    // return an HTML page with HTTP 200 instead of an HLS manifest.
    // Treat that as a failed primary source and use its configured backup.
    if (String(id) === "24" && !usingBackup && response && response.ok) {
      let primaryIsHLS = false;
      try {
        const primaryBody = (await response.clone().text())
          .replace(/^\uFEFF/, "")
          .trimStart();
        primaryIsHLS = primaryBody.startsWith("#EXTM3U");
      } catch (primaryInspectError) {
        console.warn("ALWAN1_PRIMARY_INSPECT_FAILED");
      }

      if (!primaryIsHLS && backupEnabled) {
        const primaryStatus = response.status;
        try { if (response.body) await response.body.cancel(); } catch {}
        usingBackup = true;
        cleanUrl = backupUrl;
        channelHeaders = normalizeChannelHeaders({
          ...(channel.headers && typeof channel.headers === "object" ? channel.headers : {}),
          ...(channel.backupHeaders && typeof channel.backupHeaders === "object" ? channel.backupHeaders : {})
        });
        headers = getUpstreamHeaders(cleanUrl, channelHeaders);
        trail.push("primary_php_response_not_hls");
        console.warn("PLAY_FAILOVER", JSON.stringify({
          channelId: String(id),
          reason: "primary_php_response_not_hls",
          primaryStatus,
          backupHost: (() => { try { return new URL(cleanUrl).hostname; } catch { return ""; } })()
        }));
        response = await fetch(cleanUrl, {
          redirect: "follow",
          headers
        });
      }
    }

    // ========================================================
    // THIRD SOURCE: only when primary and first backup both failed
    // (network error or non-OK HTTP). Skipped if no backup2Url.
    // ========================================================

    if (backup2Enabled && (!response || !response.ok)) {
      const prevStatus = response ? response.status : 0;
      try { if (response && response.body) await response.body.cancel(); } catch {}
      usingBackup = true;
      cleanUrl = backup2Url;
      usedThird = true;
      channelHeaders = normalizeChannelHeaders({
        ...(channel.headers && typeof channel.headers === "object" ? channel.headers : {}),
        ...(channel.backup2Headers && typeof channel.backup2Headers === "object" ? channel.backup2Headers : {})
      });
      headers = getUpstreamHeaders(cleanUrl, channelHeaders);
      trail.push("backup_failed_using_backup2");
      console.warn("PLAY_FAILOVER", JSON.stringify({
        channelId: String(id),
        reason: "backup_failed_using_backup2",
        previousStatus: prevStatus,
        backupHost: (() => { try { return new URL(cleanUrl).hostname; } catch { return ""; } })()
      }));
      response = await fetch(cleanUrl, {
        redirect: "follow",
        headers
      });
    }

    if (!response) throw new Error("all sources failed");

    if (usingBackup) {
      try {
        noteFailover(channel, id, trail, usedThird ? "backup2" : "backup", response.status,
          (() => { try { return new URL(cleanUrl).hostname; } catch { return ""; } })());
      } catch {}
      console.log("PLAYBACK_USING_BACKUP", JSON.stringify({
        channelId: String(id),
        backupHost: (() => { try { return new URL(cleanUrl).hostname; } catch { return ""; } })(),
        status: response.status
      }));
    }

    let upstreamTarget =
      {};

    try {

      const responseUrl =
        new URL(
          response.url ||
          cleanUrl
        );

      upstreamTarget = {

        protocol:
          responseUrl.protocol,

        hostname:
          responseUrl.hostname,

        port:
          responseUrl.port ||
          (
            responseUrl.protocol ===
            "https:"
              ? "443"
              : "80"
          )

      };

    } catch {}

    const upstreamContentType =
      response.headers.get("content-type") || "";
    const upstreamContentLength =
      response.headers.get("content-length") || "";
    let finalTargetHost = "";
    try {
      finalTargetHost = new URL(response.url || cleanUrl).hostname;
    } catch {}

    // Diagnostic only: do not consume the response body or alter player behavior.
    console.log(
      "PLAY_UPSTREAM_RESPONSE",
      JSON.stringify({
        status: response.status,
        target: upstreamTarget,
        finalHost: finalTargetHost,
        contentType: upstreamContentType.slice(0, 120),
        contentLength: upstreamContentLength || null,
        redirected: response.redirected
      })
    );
    if (!response.ok) {
      recordAdminEvent({ type: "play_error", channelId: String(id), status: response.status, ok: false, host: finalTargetHost, message: "فشل المصدر أثناء التشغيل" });
    }

    // For this single diagnostic channel, capture a short sanitized error
    // hint from the upstream response without consuming the playback body.
    if (String(id) === "b8_FHD" && !response.ok) {
      try {
        const errorHint = (await response.clone().text())
          .slice(0, 1200)
          .replace(/<[^>]*>/g, " ")
          .replace(/https?:[^\s"'<>]+/gi, "[url]")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 500);
        console.log("PLAY_UPSTREAM_ERROR_HINT", JSON.stringify({
          channelId: String(id),
          status: response.status,
          hint: errorHint
        }));
      } catch (diagnosticError) {
        console.log("PLAY_UPSTREAM_ERROR_HINT", JSON.stringify({
          channelId: String(id),
          status: response.status,
          hintReadFailed: true
        }));
      }
    }

    // If the upstream explicitly reports a tiny body, inspect a clone only.
    // The live response body remains untouched for normal playback.
    const reportedLength = Number(upstreamContentLength);
    if (Number.isFinite(reportedLength) && reportedLength > 0 && reportedLength <= 1024) {
      try {
        const tinyBytes = new Uint8Array(await response.clone().arrayBuffer());
        const tinyHex = Array.from(tinyBytes.slice(0, 64))
          .map(byte => byte.toString(16).padStart(2, "0"))
          .join(" ");
        const tinyText = new TextDecoder()
          .decode(tinyBytes.slice(0, 256))
          .replace(/[^\\x20-\\x7E\\r\\n\\t]/g, ".");
        console.warn(
          "PLAY_UPSTREAM_TINY_BODY",
          JSON.stringify({
            length: tinyBytes.length,
            hex: tinyHex,
            printable: tinyText
          })
        );
      } catch (diagnosticError) {
        console.warn("PLAY_UPSTREAM_TINY_BODY_READ_FAILED");
      }
    }

    if (!response.ok) {

      return text(
        `Upstream error: ${response.status}`,
        response.status
      );

    }

    const contentType =
      response.headers.get(
        "content-type"
      ) || "";

    const finalSourceUrl =
      response.url ||
      cleanUrl;

    // ========================================================
    // RAW STREAM PASSTHROUGH (FLV / OTHER NON-HLS)
    // Dedicated endpoint: /api/play.flv?id=TOD2
    // This forwards the original stream; it does not transcode it.
    // ========================================================

    if (forceRaw) {
      const rawHeaders = new Headers({
        "Content-Type": contentType || "application/octet-stream",
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff"
      });

      for (const headerName of ["content-length", "content-range", "accept-ranges"]) {
        const headerValue = response.headers.get(headerName);
        if (headerValue) rawHeaders.set(headerName, headerValue);
      }

      return new Response(response.body, {
        status: response.status,
        headers: rawHeaders
      });
    }

    // ========================================================
    // DETECT HLS EVEN WHEN THE SOURCE URL ENDS WITH .CSS
    // Some HLS providers expose an M3U8 manifest through a
    // .css URL and require a channel-specific User-Agent.
    // Inspect the body only for CSS-like source URLs so normal
    // binary/video responses can continue streaming untouched.
    // ========================================================

    let isHLSManifest =
      isProbablyM3U8(
        finalSourceUrl,
        contentType
      );

    let detectedManifestBody =
      null;

    if (!isHLSManifest) {

      let sourceLooksLikeCss =
        false;

      try {

        const parsedSource =
          new URL(
            finalSourceUrl
          );

        const parsedRequestedSource =
          new URL(
            cleanUrl
          );

        sourceLooksLikeCss =
          /\.css$/i.test(
            parsedSource.pathname
          ) ||
          /\.css$/i.test(
            parsedRequestedSource.pathname
          ) ||
          /\.php$/i.test(
            parsedSource.pathname
          ) ||
          /\.php$/i.test(
            parsedRequestedSource.pathname
          ) ||
          parsedSource.hostname
            .toLowerCase() ===
            "assets.pushyourcss.world";

      } catch {}

      if (sourceLooksLikeCss) {

        const candidateBody =
          await response.clone().text();

        const trimmedBody =
          candidateBody
            .replace(/^\uFEFF/, "")
            .trimStart();

        if (
          trimmedBody.startsWith(
            "#EXTM3U"
          )
        ) {

          isHLSManifest = true;
          detectedManifestBody =
            candidateBody;

        }

      }

    }

    // ========================================================
    // REWRITE HLS MANIFEST
    // ========================================================

    if (isHLSManifest) {

      const body =
        detectedManifestBody !== null
          ? detectedManifestBody
          : await response.text();

      const rewritten =
        await rewriteHLSManifest(
          env,
          body,
          finalSourceUrl,
          url.origin,
          channelHeaders,
          "/api/hls",
          "",
          ["24", "25", "26"].includes(String(id)),
          ["SOLO_1", "SOLO_2", "SOLO_3", "SOLO_4", "SOLO_5", "SOLO_6"].includes(String(id)),
          String(id)
        );

      return new Response(
        rewritten,
        {

          status: 200,

          headers: {

            "Content-Type":
              "application/vnd.apple.mpegurl",

            "Access-Control-Allow-Origin":
              "*",

            "Cache-Control":
              "no-store",

            "X-Content-Type-Options":
              "nosniff"

          }

        }
      );

    }

    // ========================================================
    // NON M3U8 SOURCE
    // ========================================================

    return new Response(
      response.body,
      {

        status:
          response.status,

        headers: {

          "Content-Type":
            contentType ||
            "application/octet-stream",

          "Access-Control-Allow-Origin":
            "*",

          "Cache-Control":
            "no-store"

        }

      }
    );

  } catch (e) {

    console.error(
      "PLAY ERROR:",
      e
    );

    return text(
      "Server error: " +
      e.message,
      500
    );

  }

}

// ============================================================
// PLAYLIST M3U
// ============================================================

async function playlistApi(
  request,
  env,
  url
) {

  try {

    const data =
      await loadChannels(
        env
      );

    let m3u =
      "#EXTM3U\n";

    const host =
      url.origin;

    for (
      const category
      in data
    ) {

      const channels =
        data[
          category
        ];

      if (
        !Array.isArray(
          channels
        )
      ) {

        continue;

      }

      for (
        const ch
        of channels
      ) {

        m3u +=
          `#EXTINF:-1 tvg-id="${ch.id}" group-title="${category}",${ch.name}\n`;

        m3u +=
          `${host}/api/play.m3u8?id=${encodeURIComponent(ch.id)}\n`;

      }

    }

    return new Response(
      m3u,
      {

        status: 200,

        headers: {

          "Content-Type":
            "application/x-mpegURL",

          "Content-Disposition":
            'attachment; filename="SuperTV.m3u"',

          "Access-Control-Allow-Origin":
            "*",

          "Cache-Control":
            "no-store"

        }

      }
    );

  } catch (e) {

    console.error(
      "PLAYLIST ERROR:",
      e
    );

    return text(
      "Playlist error: " +
      e.message,
      500
    );

  }

}

// ============================================================
// OLD PROXY M3U8
// ============================================================

async function proxyM3u8Api(
  request,
  env,
  url
) {

  const security =
    await securityGuard(
      request,
      env,
      "proxy"
    );

  if (
    !security.allowed
  ) {

    return security.response;

  }

  const target =
    url.searchParams.get(
      "url"
    );

  if (!target) {

    return text(
      "Missing url",
      400
    );

  }

  try {

    const uaSettings = await getServerUASettings();
    const upstream =
      await fetchUpstream(
        target,
        request,
        {},
        uaSettings.proxyUA
      );

    const contentType =
      upstream.headers.get(
        "content-type"
      ) || "";

    if (
      isProbablyM3U8(
        target,
        contentType
      )
    ) {

      const body =
        await upstream.text();

      const rewritten =
        await rewriteHLSManifest(
          env,
          body,
          upstream.url ||
            target,
          url.origin
        );

      return new Response(
        rewritten,
        {

          status:
            upstream.status,

          headers: {

            "Content-Type":
              "application/vnd.apple.mpegurl",

            "Access-Control-Allow-Origin":
              "*",

            "Cache-Control":
              "no-store"

          }

        }
      );

    }

    return new Response(
      upstream.body,
      {

        status:
          upstream.status,

        headers: {

          "Content-Type":
            contentType ||
            "application/octet-stream",

          "Access-Control-Allow-Origin":
            "*",

          "Cache-Control":
            "no-store"

        }

      }
    );

  } catch (e) {

    console.error(
      "PROXY ERROR:",
      e
    );

    return text(
      "Proxy error",
      500
    );

  }

}

// ============================================================
// OLD TS PROXY
// ============================================================

async function tsApi(
  request,
  env,
  url
) {

  const security =
    await securityGuard(
      request,
      env,
      "ts"
    );

  if (
    !security.allowed
  ) {

    return security.response;

  }

  const target =
    url.searchParams.get(
      "url"
    );

  if (!target) {

    return text(
      "Missing url",
      400
    );

  }

  try {

    const upstream =
      await fetchUpstream(
        target,
        request
      );

    return new Response(
      upstream.body,
      {

        status:
          upstream.status,

        headers: {

          "Content-Type":
            upstream.headers.get(
              "content-type"
            ) ||
            "video/mp2t",

          "Access-Control-Allow-Origin":
            "*"

        }

      }
    );

  } catch (e) {

    console.error(
      "TS ERROR:",
      e
    );

    return text(
      "TS Proxy Error",
      500
    );

  }

}

// ============================================================
// SAVE API
// ============================================================
//
// KV يستخدم هنا فقط للحفظ الإداري.
// تشغيل القنوات لا يستخدم KV.
// ============================================================

async function saveApi(
  request,
  env
) {

  const security =
    await securityGuard(
      request,
      env,
      "save"
    );

  if (
    !security.allowed
  ) {

    return security.response;

  }

  if (
    request.method !==
    "POST"
  ) {

    return json(
      {
        error:
          "Method not allowed"
      },
      405
    );

  }

  try {

    const body =
      await request.json();

    if (!env.DATA_KV) {

      return json(
        {
          error:
            "DATA_KV is not configured"
        },
        500
      );

    }

    await env.DATA_KV.put(
      "channels",
      JSON.stringify(
        body
      )
    );

    // تحديث Memory Cache فقط
    CHANNELS_MEMORY_CACHE =
      body;

    CHANNELS_MEMORY_CACHE_TIME =
      Date.now();

    return json(
      {
        status:
          "ok"
      }
    );

  } catch (e) {

    console.error(
      "SAVE ERROR:",
      e
    );

    return json(
      {
        error:
          e.message
      },
      500
    );

  }

}

// ============================================================
// ADMIN API (ADMIN_SECRET + GITHUB_TOKEN)
// Channel edits are committed to channels.json on GitHub.
// No KV reads/writes are used by the admin dashboard.
// ============================================================

function adminAuthorized(request, env) {
  const expected = env.ADMIN_SECRET || "";
  const supplied = request.headers.get("X-Admin-Key") || "";
  return Boolean(expected && supplied && supplied === expected);
}

function validateChannelsData(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  let total = 0;
  for (const [group, items] of Object.entries(data)) {
    if (!group.trim() || !Array.isArray(items)) return false;
    for (const ch of items) {
      total++;
      if (!ch || typeof ch !== "object" || !String(ch.id || "").trim() ||
          !String(ch.name || "").trim() || !String(ch.url || "").trim()) return false;
      try {
        const u = new URL(ch.url);
        if (u.protocol !== "https:" && u.protocol !== "http:") return false;
      } catch { return false; }
    }
  }
  return total <= 2000;
}

async function adminApi(request, env, url) {
  if (!adminAuthorized(request, env)) {
    return json({ error: "غير مصرح. تحقق من مفتاح الإدارة." }, 401);
  }

  if (url.pathname.startsWith("/api/admin/matches")) {
    const matchesResponse = await matchesAdminApi(request, env, url);
    if (matchesResponse) return matchesResponse;
  }

  // Protected in-admin HLS preview. Accept a saved channel ID/group only;
  // never accept an arbitrary upstream URL from the browser.
  if (url.pathname === "/api/admin/preview" && (request.method === "POST" || request.method === "GET")) {
    let body = {};
    if (request.method === "GET") {
      body = { id: url.searchParams.get("id") || "", group: url.searchParams.get("group") || "" };
    } else {
      try { body = await request.json(); } catch { return json({ error: "بيانات غير صالحة" }, 400); }
    }
    const id = String(body.id || "").trim();
    const group = String(body.group || "").trim();
    if (!id || !group || id.length > 160 || group.length > 160) {
      return json({ error: "اختر قناة محفوظة للمعاينة." }, 400);
    }
    try {
      const data = await loadChannels(env);
      const list = Array.isArray(data[group]) ? data[group] : [];
      const channel = list.find(item => String(item.id) === id);
      if (!channel || !channel.url) return json({ error: "القناة غير موجودة في ملف القنوات الحالي." }, 404);
      if (channel.enabled === false) return json({ error: "هذه القناة متوقفة. فعّلها أولًا لمعاينة البث." }, 409);
      let target;
      try {
        target = new URL(String(channel.url));
        if (target.protocol !== "https:" && target.protocol !== "http:") throw new Error("protocol");
      } catch { return json({ error: "رابط المصدر المحفوظ غير صالح." }, 400); }
      const uaSettings = await getServerUASettings();
      const upstream = await fetchUpstream(target.href, request, channel.headers || {}, uaSettings.proxyUA);
      if (!upstream.ok) {
        try { await upstream.body?.cancel(); } catch {}
        return json({ error: "المصدر رفض المعاينة (HTTP " + upstream.status + "). راجع صلاحية الرابط ورؤوس المصدر." }, 502);
      }
      const contentType = upstream.headers.get("content-type") || "";
      const finalUrl = upstream.url || target.href;
      const bodyText = await upstream.text();
      if (!bodyText.replace(/^\uFEFF/, "").trimStart().startsWith("#EXTM3U")) {
        return json({ error: "المصدر لم يُرجع قائمة HLS بصيغة M3U8؛ هذه المعاينة تدعم HLS فقط.", contentType }, 415);
      }
      const manifest = await rewriteHLSManifest(env, bodyText, finalUrl, url.origin, channel.headers || {}, "/api/admin/preview-hls");
      recordAdminEvent({ type: "admin_preview", status: 200, ok: true, host: target.hostname, message: "بدء معاينة قناة محفوظة" });
      return new Response(manifest, { status: 200, headers: {
        "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
        "Cache-Control": "no-store, no-cache, must-revalidate",
        "X-Content-Type-Options": "nosniff"
      }});
    } catch (e) {
      return json({ error: "تعذر تجهيز المعاينة: " + String(e.message || e).slice(0, 180) }, 502);
    }
  }

  if (url.pathname === "/api/admin/preview-hls" && request.method === "GET") {
    const token = url.searchParams.get("token");
    if (!token) return text("Missing token", 400);
    const decoded = await verifyHLSToken(env, token);
    if (!decoded) return text("Invalid or expired preview token", 403);
    let target;
    try {
      target = new URL(decoded.url);
      if (target.protocol !== "https:" && target.protocol !== "http:") throw new Error("protocol");
    } catch { return text("Invalid upstream URL", 400); }
    try {
      const uaSettings = await getServerUASettings();
      const upstream = await fetchUpstream(target.href, request, decoded.headers, uaSettings.proxyUA);
      if (!upstream.ok) {
        try { await upstream.body?.cancel(); } catch {}
        return text("Upstream returned HTTP " + upstream.status, 502);
      }
      const contentType = upstream.headers.get("content-type") || "";
      const finalUrl = upstream.url || target.href;
      const isManifest = isProbablyM3U8(finalUrl, contentType);
      if (isManifest) {
        const bodyText = await upstream.text();
        if (bodyText.replace(/^\uFEFF/, "").trimStart().startsWith("#EXTM3U")) {
          const manifest = await rewriteHLSManifest(env, bodyText, finalUrl, url.origin, decoded.headers, "/api/admin/preview-hls");
          return new Response(manifest, { status: upstream.status, headers: {
            "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
            "Cache-Control": "no-store, no-cache, must-revalidate",
            "X-Content-Type-Options": "nosniff"
          }});
        }
        return text("Invalid HLS manifest", 502);
      }
      const headers = new Headers();
      for (const name of ["Content-Type", "Content-Length", "Content-Range", "Accept-Ranges"]) {
        const value = upstream.headers.get(name);
        if (value) headers.set(name, value);
      }
      headers.set("Cache-Control", "no-store");
      headers.set("X-Content-Type-Options", "nosniff");
      return new Response(upstream.body, { status: upstream.status, headers });
    } catch (e) {
      return text("Preview upstream error: " + String(e.message || e).slice(0, 160), 502);
    }
  }

  if (url.pathname === "/api/admin/server-ua" && request.method === "GET") {
    const settings = await getServerUASettings();
    return json({ status: "ok", settings });
  }

  if (url.pathname === "/api/admin/server-ua" && request.method === "POST") {
    let body;
    try { body = await request.json(); } catch { return json({ error: "بيانات غير صالحة" }, 400); }
    const newUA = typeof body.newUA === "string" ? body.newUA.trim() : "";
    const oldUA = typeof body.oldUA === "string" ? body.oldUA.trim() : "";
    const proxyUA = typeof body.proxyUA === "string" ? body.proxyUA.trim() : "";
    if (!newUA || !oldUA || !proxyUA || newUA.length > 200 || oldUA.length > 200 || proxyUA.length > 512 || /[\\r\\n]/.test(newUA + oldUA + proxyUA)) {
      return json({ error: "أدخل قيمتي User-Agent صحيحتين، بحد أقصى 200 حرف لكل قيمة." }, 400);
    }
    try {
      const result = await saveServerUASettings(env, newUA, oldUA, proxyUA);
      return json({ status: "ok", message: "تم حفظ إعدادات User-Agent للسيرفر. قد يستغرق انتشارها حتى 30 ثانية.", settings: result.settings });
    } catch (e) {
      return json({ error: "تعذر حفظ إعدادات السيرفر", detail: e.message }, 502);
    }
  }

  if (url.pathname === "/api/admin/failovers" && request.method === "GET") {
    return json({
      status: "ok",
      scope: "ذاكرة Worker الحالية فقط؛ تُمسح عند تبديل النسخة أو إعادة تشغيلها، والأرقام تخص هذه النسخة من السيرفر",
      summary: [...FAILOVER_STATS.values()].sort((a, b) => b.count - a.count).slice(0, 200),
      recent: ADMIN_EVENT_LOGS.filter(x => x.type === "failover").slice(0, 60),
      timestamp: new Date().toISOString()
    });
  }

  if (url.pathname === "/api/admin/logs" && request.method === "GET") {
    return json({ status: "ok", scope: "ذاكرة Worker الحالية فقط؛ السجلات تُمسح عند تبديل النسخة أو إعادة تشغيلها", logs: ADMIN_EVENT_LOGS.slice(0, 100), timestamp: new Date().toISOString() });
  }


  // GitHub-backed channel history; admin authorization is enforced above.
  if (url.pathname === "/api/admin/history" && request.method === "GET") {
    if (!env.GITHUB_TOKEN) return json({ error: "يجب ضبط GITHUB_TOKEN لعرض سجل التعديلات." }, 503);
    const apiBase = "https://api.github.com/repos/SUPERTV18/super-tv-worker";
    const headers = {
      "Authorization": "Bearer " + env.GITHUB_TOKEN,
      "Accept": "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "SUPER-TV-Admin"
    };
    const requestedSha = url.searchParams.get("sha");
    try {
      if (requestedSha) {
        if (!/^[0-9a-f]{7,40}$/i.test(requestedSha)) return json({ error: "معرّف النسخة غير صالح." }, 400);
        const response = await fetch(apiBase + "/contents/public/data/channels.json?ref=" + encodeURIComponent(requestedSha), { headers });
        const payload = await response.json();
        if (!response.ok) return json({ error: response.status === 404 ? "ملف القنوات غير موجود في هذه النسخة." : "تعذر قراءة النسخة من GitHub.", detail: payload.message }, response.status === 404 ? 404 : 502);
        const binary = atob(String(payload.content || "").replace(/\s/g, ""));
        const bytes = Uint8Array.from(binary, ch => ch.charCodeAt(0));
        const channels = JSON.parse(new TextDecoder().decode(bytes));
        if (!validateChannelsData(channels)) return json({ error: "النسخة التاريخية تحتوي بيانات قنوات غير صالحة." }, 422);
        return json({ sha: requestedSha, channels });
      }
      const response = await fetch(apiBase + "/commits?path=public/data/channels.json&per_page=30", { headers });
      const payload = await response.json();
      if (!response.ok) return json({ error: "تعذر تحميل سجل GitHub.", detail: payload.message }, 502);
      const commits = payload.map(item => ({
        sha: item.sha,
        message: item.commit?.message || "",
        date: item.commit?.committer?.date || item.commit?.author?.date || "",
        author: item.author?.login || item.commit?.author?.name || "غير معروف"
      }));
      return json({ status: "ok", commits });
    } catch (e) {
      return json({ error: "فشل الاتصال بسجل GitHub.", detail: String(e.message || e) }, 502);
    }
  }

  if (url.pathname === "/api/admin/restore" && request.method === "POST") {
    if (!env.GITHUB_TOKEN) return json({ error: "يجب ضبط GITHUB_TOKEN لاسترجاع النسخ." }, 503);
    let body;
    try { body = await request.json(); } catch { return json({ error: "بيانات الطلب غير صالحة." }, 400); }
    const sha = String(body.sha || "");
    if (!/^[0-9a-f]{7,40}$/i.test(sha)) return json({ error: "معرّف النسخة غير صالح." }, 400);
    const apiUrl = "https://api.github.com/repos/SUPERTV18/super-tv-worker/contents/public/data/channels.json";
    const headers = {
      "Authorization": "Bearer " + env.GITHUB_TOKEN,
      "Accept": "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "SUPER-TV-Admin"
    };
    try {
      const historicalResponse = await fetch(apiUrl + "?ref=" + encodeURIComponent(sha), { headers });
      const historical = await historicalResponse.json();
      if (!historicalResponse.ok) return json({ error: "تعذر قراءة النسخة المختارة.", detail: historical.message }, historicalResponse.status === 404 ? 404 : 502);
      const binary = atob(String(historical.content || "").replace(/\s/g, ""));
      const bytes = Uint8Array.from(binary, ch => ch.charCodeAt(0));
      let data;
      try { data = JSON.parse(new TextDecoder().decode(bytes)); } catch { return json({ error: "النسخة المختارة ليست JSON صالحًا." }, 422); }
      if (!validateChannelsData(data)) return json({ error: "النسخة المختارة تحتوي بيانات قنوات غير صالحة." }, 422);

      const currentResponse = await fetch(apiUrl, { headers });
      const current = await currentResponse.json();
      if (!currentResponse.ok) return json({ error: "تعذر قراءة النسخة الحالية.", detail: current.message }, 502);
      const encoded = btoa(Array.from(new TextEncoder().encode(JSON.stringify(data, null, 2)), b => String.fromCharCode(b)).join(""));
      const saveResponse = await fetch(apiUrl, {
        method: "PUT",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          message: "Restore channels from commit " + sha.slice(0, 7) + " via SUPER LIVE TV Admin",
          content: encoded,
          sha: current.sha,
          branch: "main"
        })
      });
      const saved = await saveResponse.json();
      if (!saveResponse.ok) return json({ error: "فشل حفظ النسخة المسترجعة.", detail: saved.message }, saveResponse.status === 409 ? 409 : 502);
      CHANNELS_MEMORY_CACHE = data;
      CHANNELS_MEMORY_CACHE_TIME = Date.now();
      try { await caches.default.delete(new Request(CHANNELS_GITHUB_URL, { method: "GET" })); } catch {}
      return json({ status: "ok", sha: saved.commit?.sha || null, message: "تم استرجاع القنوات وحفظها كتعديل جديد في GitHub." });
    } catch (e) {
      return json({ error: "فشل استرجاع النسخة.", detail: String(e.message || e) }, 502);
    }
  }

  if (url.pathname === "/api/admin/block" && (request.method === "POST" || request.method === "DELETE")) {
    let body = {}; try { body = await request.json(); } catch { return json({ error: "بيانات غير صالحة" }, 400); }
    const sessionId = String(body.sessionId || "");
    if (!/^[a-f0-9]{64}$/i.test(sessionId)) return json({ error: "معرّف الجهاز غير صالح" }, 400);
    if (!env.TRACKER) return json({ error: "Durable Object TRACKER غير مربوط" }, 503);
    try {
      const stub = env.TRACKER.get(env.TRACKER.idFromName("global-viewers"));
      const response = await stub.fetch("https://viewer-tracker/" + (request.method === "POST" ? "block" : "unblock"), {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId, note: String(body.note || "").slice(0, 200), now: Date.now() })
      });
      return new Response(await response.text(), { status: response.status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
    } catch (e) { return json({ error: "تعذر تحديث الحظر", detail: String(e.message || e) }, 502); }
  }

  if (url.pathname === "/api/admin/blocked" && request.method === "GET") {
    if (!env.TRACKER) return json({ error: "Durable Object TRACKER غير مربوط", blocked: [] }, 503);
    try {
      const stub = env.TRACKER.get(env.TRACKER.idFromName("global-viewers"));
      const response = await stub.fetch("https://viewer-tracker/blocked");
      return new Response(await response.text(), { status: response.status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
    } catch (e) { return json({ error: "تعذر قراءة قائمة الحظر", detail: String(e.message || e), blocked: [] }, 502); }
  }

  if (url.pathname === "/api/admin/viewer-history" && request.method === "GET") {
    if (!env.TRACKER) return json({ error: "Durable Object TRACKER غير مربوط", viewers: [] }, 503);
    try {
      const stub = env.TRACKER.get(env.TRACKER.idFromName("global-viewers"));
      const response = await stub.fetch("https://viewer-tracker/history?limit=" + encodeURIComponent(url.searchParams.get("limit") || "500"));
      const data = await response.json();
      if (response.ok && Array.isArray(data.viewers)) {
        const blockedIds = new Set((data.blocked || []).map(v => String(v.sessionId)));
        data.viewers = data.viewers.map(v => ({ ...v, blocked: blockedIds.has(String(v.sessionId)),
          device: v.device || classifyViewerDevice(v.ua), app: v.app || classifyViewerApp(v.ua) }));
        data.blockedCount = Number(data.blockedCount) || blockedIds.size;
      }
      return json(data, response.status);
    } catch (e) { return json({ error: "تعذر قراءة سجل المشاهدين", detail: String(e.message || e), viewers: [] }, 502); }
  }

  if (url.pathname === "/api/admin/viewers" && request.method === "GET") {
    if (!env.TRACKER) return json({ error: "Durable Object TRACKER غير مربوط بإعدادات Worker.", status: "unavailable", viewers: [] }, 503);
    try {
      const stub = env.TRACKER.get(env.TRACKER.idFromName("global-viewers"));
      const response = await stub.fetch("https://viewer-tracker/list", { method: "GET" });
      const data = await response.json();
      if (response.ok && Array.isArray(data.viewers)) {
        const blockedIds = new Set((data.blocked || []).map(v => String(v.sessionId)));
        data.viewers = data.viewers.map(v => ({ ...v, blocked: blockedIds.has(String(v.sessionId)) }));
        try {
          const channels = await loadChannels(env);
          const index = new Map();
          for (const [group, items] of Object.entries(channels)) {
            if (!Array.isArray(items)) continue;
            for (const ch of items) index.set(String(ch.id), { name: String(ch.name || ch.id), group });
          }
          data.viewers = data.viewers.map(v => ({
            ...v,
            device: v.device || classifyViewerDevice(v.ua),
            app: v.app || classifyViewerApp(v.ua),
            name: index.get(String(v.ch))?.name || String(v.ch),
            group: index.get(String(v.ch))?.group || ""
          }));
        } catch {}
      }
      return json({ ...data, status: response.ok ? "ok" : "unavailable" }, response.status);
    } catch (e) {
      return json({ error: "تعذر قراءة جلسات المشاهدة", detail: String(e.message || e), viewers: [] }, 502);
    }
  }

  if (url.pathname === "/api/admin/check-channels" && request.method === "POST") {
    let body = {};
    try { body = await request.json(); } catch {}
    let data;
    try { data = await loadChannels(env); } catch (e) { return json({ error: "تعذر تحميل القنوات", detail: e.message }, 500); }
    const wanted = Array.isArray(body.ids) ? new Set(body.ids.map(String)) : null;
    const candidates = [];
    for (const [group, items] of Object.entries(data)) {
      if (!Array.isArray(items)) continue;
      for (const ch of items) {
        if (ch && ch.url && (!wanted || wanted.has(String(ch.id)))) candidates.push({ id: String(ch.id), name: String(ch.name || ch.id), group, url: String(ch.url), headers: ch.headers || {} });
      }
    }
    const batch = candidates.slice(0, 25);
    const results = [];
    for (const ch of batch) {
      const started = Date.now();
      try {
        const target = new URL(ch.url);
        if (target.protocol !== "http:" && target.protocol !== "https:") throw new Error("Unsupported protocol");
        const uaSettings = await getServerUASettings();
        const headers = getUpstreamHeaders(target.href, ch.headers, uaSettings.proxyUA);
        const response = await fetch(target.href, { method: "GET", redirect: "follow", headers, signal: AbortSignal.timeout(8000) });
        const contentType = response.headers.get("content-type") || "";
        let playlistText = "";
        let playlistDetected = false;
        let firstMediaUri = "";
        let playlistKind = "";
        // Read only a small prefix, then cancel; never download a full playlist.
        if (response.ok && response.body) {
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let bytes = 0;
          try {
            while (bytes < 16384) {
              const part = await reader.read();
              if (part.done) break;
              bytes += part.value.byteLength;
              playlistText += decoder.decode(part.value, { stream: true });
              if (playlistText.includes("#EXTM3U") && playlistText.includes("\\n")) break;
              if (bytes >= 16384) break;
            }
          } finally {
            try { await reader.cancel(); } catch {}
          }
          playlistDetected = playlistText.trimStart().startsWith("#EXTM3U");
          if (playlistDetected) {
            const lines = playlistText.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
            playlistKind = lines.some(line => line.startsWith("#EXT-X-STREAM-INF")) ? "master"
              : lines.some(line => line.startsWith("#EXTINF")) ? "media" : "playlist";
            const afterExtinf = lines.findIndex(line => line.startsWith("#EXTINF"));
            const nextUri = afterExtinf >= 0 ? lines.slice(afterExtinf + 1).find(line => !line.startsWith("#")) : "";
            const variantIndex = lines.findIndex(line => line.startsWith("#EXT-X-STREAM-INF"));
            const nextVariant = variantIndex >= 0 ? lines.slice(variantIndex + 1).find(line => !line.startsWith("#")) : "";
            firstMediaUri = nextUri || nextVariant || "";
          }
        } else {
          try { await response.body?.cancel(); } catch {}
        }
        let segmentStatus = null;
        let segmentElapsedMs = null;
        let segmentError = "";
        if (response.ok && playlistDetected && firstMediaUri) {
          try {
            const mediaUrl = new URL(firstMediaUri, response.url || target.href);
            if (mediaUrl.protocol !== "http:" && mediaUrl.protocol !== "https:") throw new Error("Unsupported media URL protocol");
            const mediaStarted = Date.now();
            const mediaResponse = await fetch(mediaUrl.href, {
              method: "GET",
              redirect: "follow",
              headers: { ...headers, Range: "bytes=0-0" },
              signal: AbortSignal.timeout(5000)
            });
            segmentStatus = mediaResponse.status;
            segmentElapsedMs = Date.now() - mediaStarted;
            try { await mediaResponse.body?.cancel(); } catch {}
            if (!mediaResponse.ok && mediaResponse.status !== 206) segmentError = "أول ملف تابع للقائمة لم يستجب بنجاح";
          } catch (mediaError) {
            segmentError = String(mediaError.message || mediaError);
          }
        }
        const category = response.status === 403 ? "source_forbidden"
          : response.status === 401 ? "source_unauthorized"
          : response.status === 404 ? "source_not_found"
          : response.status >= 500 ? "upstream_server_error"
          : response.status >= 400 ? "http_error"
          : !response.ok ? "http_redirect_or_other"
          : playlistDetected && segmentStatus !== null && !(segmentStatus >= 200 && segmentStatus < 300) ? "hls_media_error"
          : response.ok ? "http_ok" : "http_redirect_or_other";
        const categoryLabel = response.status === 403 ? "رفض المصدر (403)"
          : response.status === 401 ? "يتطلب صلاحية (401)"
          : response.status === 404 ? "المصدر غير موجود (404)"
          : response.status >= 500 ? "خطأ في خادم المصدر"
          : response.status >= 400 ? "خطأ HTTP"
          : !response.ok ? "استجابة غير متوقعة"
          : playlistDetected && segmentStatus !== null && !(segmentStatus >= 200 && segmentStatus < 300) ? "قائمة HLS موجودة لكن أول ملف تابع فشل"
          : playlistDetected && segmentStatus !== null ? "قائمة HLS وأول ملف تابع استجابا"
          : playlistDetected ? "قائمة HLS موجودة؛ لم يُحدد ملف تابع للفحص"
          : "استجابة HTTP ناجحة — نوع البث غير مؤكد";
        const result = {
          id: ch.id, name: ch.name, group: ch.group, status: response.status,
          ok: response.ok && !(playlistDetected && segmentStatus !== null && !(segmentStatus >= 200 && segmentStatus < 300)),
          category, categoryLabel, playlistDetected, playlistKind,
          segmentStatus, segmentElapsedMs, segmentError,
          contentType, elapsedMs: Date.now() - started,
          finalHost: (() => { try { return new URL(response.url || target.href).hostname; } catch { return ""; } })(),
          checkedAt: new Date().toISOString()
        };
        results.push(result);
        recordAdminEvent({ type: "channel_check", channelId: ch.id, channel: ch.name, status: result.status, ok: result.ok, elapsedMs: result.elapsedMs, message: result.ok ? "فحص المصدر نجح" : "استجابة HTTP غير ناجحة" });
      } catch (e) {
        const errorMessage = String(e.message || e);
        const timedOut = /timeout|timed out|abort/i.test(errorMessage) || e?.name === "TimeoutError";
        const result = { id: ch.id, name: ch.name, group: ch.group, status: 0, ok: false, category: timedOut ? "timeout" : "connection_error", categoryLabel: timedOut ? "انتهت مهلة الفحص" : "فشل اتصال بالمصدر", contentType: "", elapsedMs: Date.now() - started, error: timedOut ? "لم يستجب المصدر خلال المهلة المحددة" : errorMessage, checkedAt: new Date().toISOString() };
        results.push(result);
        recordAdminEvent({ type: "channel_check", channelId: ch.id, channel: ch.name, status: 0, ok: false, elapsedMs: result.elapsedMs, message: result.error });
      }
    }
    return json({ status: "ok", checked: results.length, totalAvailable: candidates.length, limited: candidates.length > batch.length, results, timestamp: new Date().toISOString() });
  }

  if (url.pathname === "/api/admin/stats" && request.method === "GET") {
    let channelCount = 0;
    let groupCount = 0;
    let viewerTotal = 0;
    const viewers = [];
    try {
      const data = await loadChannels(env);
      groupCount = Object.keys(data).length;
      for (const [group, items] of Object.entries(data)) {
        if (!Array.isArray(items)) continue;
        channelCount += items.length;
        for (const ch of items) {
          const v = VIEWERS_MEMORY.get(String(ch.id));
          const count = v && v.resetAt > Date.now() ? v.count : 0;
          viewerTotal += count;
          viewers.push({ id: String(ch.id), name: ch.name || String(ch.id), group, viewers: count });
        }
      }
      return json({
        status: "ok",
        channelCount,
        groupCount,
        activeViewerRequests: viewerTotal,
        viewerStatsScope: "عداد طلبات مؤقت داخل ذاكرة Worker؛ الجلسات الفعلية تُعرض من Durable Object",
        viewers,
        timestamp: new Date().toISOString()
      });
    } catch (e) {
      return json({ error: "تعذر تحميل القنوات", detail: e.message }, 500);
    }
  }

  if (url.pathname === "/api/admin/test" && request.method === "POST") {
    let body;
    try { body = await request.json(); } catch { return json({ error: "بيانات غير صالحة" }, 400); }
    let target;
    try {
      target = new URL(String(body.url || ""));
      if (target.protocol !== "https:" && target.protocol !== "http:") throw new Error("protocol");
    } catch { return json({ error: "رابط غير صالح" }, 400); }
    try {
      const uaSettings = await getServerUASettings();
      const headers = getUpstreamHeaders(target.href, body.headers || {}, uaSettings.proxyUA);
      const response = await fetch(target.href, { method: "GET", redirect: "follow", headers, signal: AbortSignal.timeout(8000) });
      const result = {
        status: response.status,
        ok: response.ok,
        contentType: response.headers.get("content-type") || "",
        contentLength: response.headers.get("content-length") || null,
        redirected: response.redirected,
        finalHost: (() => { try { return new URL(response.url || target.href).hostname; } catch { return ""; } })()
      };
      try { await response.body?.cancel(); } catch {}
      recordAdminEvent({ type: "source_test", status: result.status, ok: result.ok, host: result.finalHost, elapsedMs: null, message: result.ok ? "اختبار المصدر نجح" : "المصدر أعاد HTTP " + result.status });
      return json(result);
    } catch (e) {
      return json({ error: "فشل الاتصال بالمصدر", detail: e.message }, 502);
    }
  }

  if (url.pathname === "/api/admin/channels" && request.method === "GET") {
    try { return json(await loadChannels(env)); }
    catch (e) { return json({ error: e.message }, 500); }
  }

  if (url.pathname === "/api/admin/channels" && request.method === "POST") {
    if (!env.GITHUB_TOKEN) {
      return json({ error: "يجب ضبط GitHub Secret باسم GITHUB_TOKEN في إعدادات Worker." }, 503);
    }
    let data;
    try { data = await request.json(); } catch { return json({ error: "JSON غير صالح" }, 400); }
    if (!validateChannelsData(data)) {
      return json({ error: "بيانات القنوات غير صالحة. تأكد من المجموعة والمعرّف والاسم والرابط." }, 400);
    }
    const apiUrl = "https://api.github.com/repos/SUPERTV18/super-tv-worker/contents/public/data/channels.json";
    const apiHeaders = {
      "Authorization": "Bearer " + env.GITHUB_TOKEN,
      "Accept": "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "SUPER-TV-Admin"
    };
    try {
      const currentResponse = await fetch(apiUrl, { headers: apiHeaders });
      if (!currentResponse.ok) throw new Error("GitHub read failed: " + currentResponse.status);
      const current = await currentResponse.json();
      const encoded = btoa(Array.from(new TextEncoder().encode(JSON.stringify(data, null, 2)), b => String.fromCharCode(b)).join(""));
      const saveResponse = await fetch(apiUrl, {
        method: "PUT",
        headers: { ...apiHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          message: "Update channels from SUPER LIVE TV Admin",
          content: encoded,
          sha: current.sha,
          branch: "main"
        })
      });
      const saveResult = await saveResponse.json();
      if (!saveResponse.ok) throw new Error(saveResult.message || ("GitHub write failed: " + saveResponse.status));

      CHANNELS_MEMORY_CACHE = data;
      CHANNELS_MEMORY_CACHE_TIME = Date.now();
      try {
        const cachedRequest = new Request(CHANNELS_GITHUB_URL, { method: "GET" });
        await caches.default.delete(cachedRequest);
      } catch {}
      return json({ status: "ok", message: "تم حفظ القنوات في GitHub بنجاح", commit: saveResult.commit?.sha || null });
    } catch (e) {
      console.error("ADMIN CHANNEL SAVE ERROR", e.message);
      return json({ error: "فشل الحفظ إلى GitHub", detail: e.message }, 502);
    }
  }

  return json({ error: "Method not allowed" }, 405);
}

// ============================================================
// MATCHES ADMIN  (جدول المباريات)
// يعدّل ملف matchesdawry.json في مستودع match-api- على GitHub.
// الـ API العام https://matches-api.super-stv.workers.dev/api/matches يقرأ منه.
// Secret مطلوب:  MATCHES_GITHUB_TOKEN  (Contents: Read and write على SUPERTV18/match-api-)
// لو لم يوجد يُستخدم GITHUB_TOKEN (يلزم أن يملك صلاحية على المستودع نفسه).
// ============================================================

const MATCHES_GH = { owner: "SUPERTV18", repo: "match-api-", path: "matchesdawry.json", branch: "main" };
const MATCHES_MAX = 1500;
// ملفات الجداول المتاحة: league = الدوريات (الافتراضي) ، national = المنتخبات
const MATCHES_FILES = { league: "matchesdawry.json", national: "matches.json" };
function matchesFileOf(url) {
  const k = url.searchParams.get("file") || "league";
  return MATCHES_FILES[k] || MATCHES_FILES.league;
}

function matchesToken(env) { return env.MATCHES_GITHUB_TOKEN || env.GITHUB_TOKEN || ""; }

async function matchesGh(env, path, init) {
  const token = matchesToken(env);
  if (!token) throw Object.assign(new Error("يجب ضبط Secret باسم MATCHES_GITHUB_TOKEN في إعدادات Worker."), { status: 503 });
  const res = await fetch("https://api.github.com/repos/" + MATCHES_GH.owner + "/" + MATCHES_GH.repo + path, {
    ...(init || {}),
    headers: {
      "Authorization": "Bearer " + token,
      "Accept": "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "SUPER-TV-Admin",
      ...((init && init.headers) || {})
    }
  });
  return res;
}

function matchesB64Decode(b64) {
  const bin = atob(String(b64).replace(/\s/g, ""));
  return new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0)));
}
function matchesB64Encode(text) {
  return btoa(Array.from(new TextEncoder().encode(text), b => String.fromCharCode(b)).join(""));
}

async function matchesReadFile(env, ref, path, optional) {
  const q = "?ref=" + encodeURIComponent(ref || MATCHES_GH.branch);
  const res = await matchesGh(env, "/contents/" + (path || MATCHES_GH.path) + q);
  if (res.status === 404) { if (optional) return null; throw Object.assign(new Error("ملف المباريات غير موجود في المستودع."), { status: 404 }); }
  if (!res.ok) throw Object.assign(new Error("تعذر قراءة ملف المباريات من GitHub: " + res.status), { status: 502 });
  const meta = await res.json();
  let text;
  if (meta.content && meta.encoding === "base64") text = matchesB64Decode(meta.content);
  else {
    // الملفات الأكبر من 1MB لا تأتي بمحتوى: نقرأ blob
    const b = await matchesGh(env, "/git/blobs/" + meta.sha);
    if (!b.ok) throw Object.assign(new Error("تعذر قراءة المحتوى: " + b.status), { status: 502 });
    text = matchesB64Decode((await b.json()).content);
  }
  let data;
  try { data = JSON.parse(text.replace(/^﻿/, "")); } catch { throw Object.assign(new Error("ملف المباريات الحالي ليس JSON صالحًا."), { status: 502 }); }
  return { data, sha: meta.sha };
}

function validateMatches(data) {
  if (!Array.isArray(data)) return "الملف يجب أن يكون مصفوفة مباريات";
  if (data.length > MATCHES_MAX) return "عدد المباريات أكبر من الحد المسموح (" + MATCHES_MAX + ")";
  for (let i = 0; i < data.length; i++) {
    const m = data[i], n = "المباراة رقم " + (i + 1);
    if (!m || typeof m !== "object" || Array.isArray(m)) return n + " غير صالحة";
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(String(m.time || ""))) return n + ": صيغة الوقت يجب أن تكون YYYY-MM-DDTHH:mm:ss";
    if (!String(m.league || "").trim()) return n + ": البطولة مطلوبة";
    for (const k of ["team1", "team2"]) {
      const t = m[k];
      if (t == null) continue;
      if (typeof t !== "object" || Array.isArray(t)) return n + ": " + k + " غير صالح";
    }
    if (!String(m.title || "").trim() && !(m.team1 && m.team1.name) && !(m.team2 && m.team2.name)) return n + ": يلزم عنوان أو اسم فريق";
    if (m.channels != null) {
      if (!Array.isArray(m.channels)) return n + ": القنوات يجب أن تكون قائمة";
      for (const c of m.channels) {
        if (!c || typeof c !== "object" || !String(c.name || "").trim() || !String(c.url || "").trim()) return n + ": قناة بدون اسم أو رابط";
        if (!/^(go:[\w.\-]+|https?:\/\/\S+)$/i.test(String(c.url).trim())) return n + ": رابط قناة غير مدعوم (" + c.url + ")";
      }
    }
  }
  return "";
}

async function matchesSave(env, data, sha, message, path) {
  const body = {
    message: message || "Update matches from SUPER LIVE TV Admin",
    content: matchesB64Encode(JSON.stringify(data, null, 2) + "\n"),
    branch: MATCHES_GH.branch
  };
  if (sha) body.sha = sha;
  const res = await matchesGh(env, "/contents/" + (path || MATCHES_GH.path), {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
  });
  const out = await res.json().catch(() => ({}));
  if (res.status === 409 || res.status === 422) throw Object.assign(new Error("الملف تغيّر على GitHub أثناء الحفظ. أعد التحميل وحاول مرة أخرى."), { status: 409 });
  if (!res.ok) throw Object.assign(new Error(out.message || ("فشل الكتابة إلى GitHub: " + res.status)), { status: 502 });
  return { sha: out.content && out.content.sha, commit: out.commit && out.commit.sha };
}


// ------------------------------------------------------------
// CONFIG (قوالب القنوات + النشر التلقائي + التنبيهات) -> matches-config.json
// ------------------------------------------------------------
const MATCHES_CONFIG_PATH = "matches-config.json";
function matchesDefaultConfig() {
  return { templates: [], teams: [], leagueMap: {}, broadcasts: { byLeague: {}, byMatch: {} }, autoImport: { enabled: false, daysAhead: 1, leagues: [], hidden: true, templateId: "" }, autoPublish: { enabled: false, hoursBefore: 2 }, alerts: { enabled: false, minutesBefore: 60, noChannels: true } };
}
function matchesNormBroadcasts(b) {
  const o = { byLeague: {}, byMatch: {} };
  if (!b || typeof b !== "object") return o;
  for (const k of ["byLeague", "byMatch"]) { const v = b[k]; if (v && typeof v === "object" && !Array.isArray(v)) for (const [a, n] of Object.entries(v)) if (typeof n === "string" && n.trim()) o[k][a] = n; }
  return o;
}
function matchesNormalizeConfig(c) {
  const d = matchesDefaultConfig();
  c = c && typeof c === "object" && !Array.isArray(c) ? c : {};
  return {
    templates: Array.isArray(c.templates) ? c.templates : [],
    teams: Array.isArray(c.teams) ? c.teams : [],
    leagueMap: c.leagueMap && typeof c.leagueMap === "object" && !Array.isArray(c.leagueMap) ? c.leagueMap : {},
    broadcasts: matchesNormBroadcasts(c.broadcasts),
    autoImport: { ...d.autoImport, ...(c.autoImport || {}) },
    autoPublish: { ...d.autoPublish, ...(c.autoPublish || {}) },
    alerts: { ...d.alerts, ...(c.alerts || {}) }
  };
}
function validateMatchesConfig(c) {
  if (!c || typeof c !== "object" || Array.isArray(c)) return "الإعدادات غير صالحة";
  if (!Array.isArray(c.templates) || c.templates.length > 200) return "قائمة القوالب غير صالحة";
  const ids = new Set();
  for (const t of c.templates) {
    if (!t || typeof t !== "object") return "قالب غير صالح";
    const id = String(t.id || "").trim();
    if (!id || ids.has(id)) return "معرّف قالب مفقود أو مكرر";
    ids.add(id);
    if (!String(t.name || "").trim() || String(t.name).length > 80) return "اسم القالب مطلوب (حتى 80 حرفًا)";
    if (String(t.desc || "").length > 200) return "وصف القالب طويل";
    if (!Array.isArray(t.channels) || t.channels.length > 60) return "قنوات القالب غير صالحة";
    for (const ch of t.channels) {
      if (!ch || !String(ch.name || "").trim() || !/^(go:[\w.\-]+|https?:\/\/\S+)$/i.test(String(ch.url || "").trim())) return "قناة غير صالحة داخل القالب «" + t.name + "»";
    }
  }
  if (c.teams !== undefined) {
    if (!Array.isArray(c.teams) || c.teams.length > 3000) return "مكتبة الفرق غير صالحة";
    const names = new Set();
    for (const t of c.teams) {
      const n = t && String(t.name || "").trim();
      const f = String(t && t.flag || "").trim();
      // يُسمح بنفس الاسم لفريقين مختلفين (مثل الأهلي المصري/السعودي) إذا اختلف الشعار
      if (!n || n.length > 80 || names.has(n + "|" + f)) return "اسم فريق مفقود أو مكرر في المكتبة";
      names.add(n + "|" + f);
      if (String(t.en || "").length > 80) return "اسم إنجليزي طويل";
      if (f && !/^https?:\/\/\S+$/i.test(f)) return "رابط شعار غير صالح للفريق «" + n + "»";
      if (t.src !== undefined && (!Array.isArray(t.src) || t.src.length > 12 || t.src.some(x => typeof x !== "string" || x.length > 400))) return "مصادر الشعار غير صالحة للفريق «" + n + "»";
      if (t.lg !== undefined && (!Array.isArray(t.lg) || t.lg.length > 30 || t.lg.some(x => typeof x !== "string" || x.length > 120))) return "بطولات غير صالحة للفريق «" + n + "»";
      if (t.alias !== undefined && (!Array.isArray(t.alias) || t.alias.length > 12 || t.alias.some(a => !a || typeof a.n !== "string" || a.n.length > 80 || typeof a.f !== "string" || a.f.length > 400))) return "أسماء بديلة غير صالحة للفريق «" + n + "»";
    }
  }
  if (c.leagueMap !== undefined) {
    if (!c.leagueMap || typeof c.leagueMap !== "object" || Array.isArray(c.leagueMap)) return "خريطة أسماء البطولات غير صالحة";
    const ks = Object.keys(c.leagueMap);
    if (ks.length > 400) return "خريطة أسماء البطولات كبيرة";
    for (const k of ks) { const v = c.leagueMap[k]; if (!k || k.length > 120 || typeof v !== "string" || !v.trim() || v.length > 80) return "اسم بطولة غير صالح في الخريطة"; }
  }
  if (c.broadcasts !== undefined) {
    const b = c.broadcasts;
    if (!b || typeof b !== "object" || Array.isArray(b)) return "إعدادات القنوات الناقلة غير صالحة";
    for (const k of ["byLeague", "byMatch"]) {
      const v = b[k] === undefined ? {} : b[k];
      if (!v || typeof v !== "object" || Array.isArray(v) || Object.keys(v).length > 3000) return "إعدادات القنوات الناقلة غير صالحة";
      for (const [a, n] of Object.entries(v)) if (!a || a.length > 200 || typeof n !== "string" || !n.trim() || n.length > 160) return "قناة ناقلة غير صالحة";
    }
  }
  if (c.autoImport !== undefined) {
    const ai = c.autoImport;
    if (!ai || typeof ai !== "object" || typeof ai.enabled !== "boolean" || !Number.isInteger(Number(ai.daysAhead)) || ai.daysAhead < 0 || ai.daysAhead > 3) return "إعدادات الجلب التلقائي غير صالحة";
    if (!Array.isArray(ai.leagues) || ai.leagues.length > 100 || ai.leagues.some(x => typeof x !== "string" || !x || x.length > 120)) return "قائمة بطولات الجلب غير صالحة";
    if (typeof ai.hidden !== "boolean" || typeof (ai.templateId || "") !== "string") return "إعدادات الجلب التلقائي غير صالحة";
  }
  const a = c.autoPublish || {}, al = c.alerts || {};
  if (typeof a.enabled !== "boolean" || !(Number(a.hoursBefore) >= 0.25 && Number(a.hoursBefore) <= 24)) return "إعدادات النشر التلقائي غير صالحة";
  if (typeof al.enabled !== "boolean" || !(Number(al.minutesBefore) >= 5 && Number(al.minutesBefore) <= 720)) return "إعدادات التنبيهات غير صالحة";
  return "";
}
async function matchesLoadConfig(env) {
  const r = await matchesReadFile(env, null, MATCHES_CONFIG_PATH, true);
  if (!r) return { config: matchesDefaultConfig(), sha: null };
  return { config: matchesNormalizeConfig(r.data), sha: r.sha };
}

// ------------------------------------------------------------
// CRON: نشر تلقائي (إزالة x قبل البداية) + تنبيهات Telegram
// ------------------------------------------------------------
function matchesCairoNow() {
  try {
    return new Intl.DateTimeFormat("sv-SE", { timeZone: "Africa/Cairo", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(new Date()).replace(" ", "T");
  } catch { return new Date(Date.now() + 2 * 3600e3).toISOString().slice(0, 19); }
}
function matchesMs(s) { return Date.parse(String(s || "").slice(0, 19) + "Z"); }
function matchesIsHidden(m) { return /\sx\s*$/i.test(String(m && m.league || "")); }
function matchesTitle(m) { return ((m.team1 && m.team1.name) || "") + " × " + ((m.team2 && m.team2.name) || ""); }
function matchesEsc(s) { return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }
function matchesTelegramReady(env) { return Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID); }
async function matchesTelegram(env, html) {
  if (!matchesTelegramReady(env)) throw new Error("لم يُضبط TELEGRAM_BOT_TOKEN و TELEGRAM_CHAT_ID في الـ Worker.");
  const res = await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/sendMessage", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text: html, parse_mode: "HTML", disable_web_page_preview: true })
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok || out.ok === false) throw new Error("Telegram: " + (out.description || res.status));
  return true;
}
// منع تكرار التنبيه: KV لو متاح وإلا Cache API
async function matchesSeen(env, key) {
  try {
    if (env.DATA_KV) return Boolean(await env.DATA_KV.get("mt:" + key));
    return Boolean(await caches.default.match(new Request("https://matches-alerts.local/" + encodeURIComponent(key))));
  } catch { return false; }
}
async function matchesMarkSeen(env, key) {
  try {
    if (env.DATA_KV) await env.DATA_KV.put("mt:" + key, "1", { expirationTtl: 172800 });
    else await caches.default.put(new Request("https://matches-alerts.local/" + encodeURIComponent(key)), new Response("1", { headers: { "Cache-Control": "max-age=172800" } }));
  } catch {}
}
async function matchesStoreLastRun(env, out) {
  try {
    const body = JSON.stringify({ at: out.at, imported: out.imported.length, published: out.published.length, alerts: out.alerts.length, errors: out.errors, dry: out.dry });
    if (env.DATA_KV) await env.DATA_KV.put("mt:lastRun", body, { expirationTtl: 30 * 86400 });
    else await caches.default.put(new Request("https://matches-alerts.local/lastRun"), new Response(body, { headers: { "Cache-Control": "max-age=2592000" } }));
  } catch {}
}
async function matchesLoadLastRun(env) {
  try {
    if (env.DATA_KV) return JSON.parse(await env.DATA_KV.get("mt:lastRun") || "null");
    const r = await caches.default.match(new Request("https://matches-alerts.local/lastRun"));
    return r ? await r.json() : null;
  } catch { return null; }
}
function matchesNormName(x) { return String(x || "").split("|")[0].replace(/[ً-ٟ]/g, "").replace(/\s+/g, " ").trim().toLowerCase(); }
// ---- ربط فريق المصدر بمكتبتك: بالاسم + الشعار حتى لا يختلط فريقان بنفس الاسم ----
const MATCHES_YS_RE = /imgs\.ysscores\.com/i;
function matchesLibConflict(e, f) {
  f = String(f || "").trim();
  if (!f) return false;
  if (e.flag === f || (e.src || []).includes(f)) return false;
  if ((e.src || []).length) return true;
  return MATCHES_YS_RE.test(f) && MATCHES_YS_RE.test(e.flag || "");
}
function matchesMapTeam(t, lib, league) {
  const n = String(t.name || "").trim(), k = n.toLowerCase(), f = String(t.flag || "").trim();
  const al = lib.find(l => (l.alias || []).some(a => String(a.n).toLowerCase() === k && a.f === f));
  if (al) return { name: al.name, flag: al.flag || f };
  const ok = lib.filter(l => l.name.toLowerCase() === k || (l.en && l.en.toLowerCase() === k) || (l.alias || []).some(a => String(a.n).toLowerCase() === k)).filter(l => !matchesLibConflict(l, f));
  const lg = String(league || "").replace(/\s+x\s*$/i, "").trim();
  const e = ok.find(l => f && (l.flag === f || (l.src || []).includes(f)))
    || (lg && ok.filter(l => (l.lg || []).includes(lg)).length === 1 ? ok.find(l => (l.lg || []).includes(lg)) : null)
    || (ok.length === 1 ? ok[0] : null);
  return e ? { name: e.name, flag: e.flag || f } : { name: n, flag: f };
}
async function matchesAutoImport(env, config, dry, out) {
  const ai = config.autoImport;
  if (!ai || !ai.enabled || !(ai.leagues || []).length) return;
  const key = "imp|" + out.at.slice(0, 13);
  if (!dry && await matchesSeen(env, key)) return;
  let cur;
  try { cur = await matchesReadFile(env, null, MATCHES_FILES.league); } catch (e) { out.errors.push("الجلب التلقائي: " + e.message); return; }
  const list = Array.isArray(cur.data) ? cur.data.slice() : [];
  const lib = config.teams || [], lmap = config.leagueMap || {};
  const mine = [...new Set(list.map(m => String(m.league || "").replace(/\s+x\s*$/i, "").trim()).filter(Boolean))];
  const tpl = (config.templates || []).find(t => t.id === ai.templateId);
  const tkey = (d, a, b) => String(d).slice(0, 10) + "|" + [a, b].map(x => String(x).trim().toLowerCase()).sort().join("|");
  const exist = new Set(list.map(m => tkey(m.time, (m.team1 || {}).name, (m.team2 || {}).name)));
  const mapTeam = (t, lgName) => matchesMapTeam(t, lib, lgName);
  const mapLeague = lb => { if (lmap[lb]) return lmap[lb]; const n = matchesNormName(lb); return mine.find(x => matchesNormName(x) === n) || String(lb).split("|")[0].trim(); };
  const day0 = out.at.slice(0, 10), added = [];
  for (let i = 0; i <= Number(ai.daysAhead || 0); i++) {
    const day = new Date(Date.parse(day0 + "T00:00:00Z") + i * 864e5).toISOString().slice(0, 10);
    let src;
    try { src = await matchesFetchSource(day); } catch (e) { out.errors.push("الجلب التلقائي (" + day + "): " + e.message); continue; }
    for (const m of src.matches) {
      if (!ai.leagues.includes(m.league)) continue;
      const lgName = mapLeague(m.league), a = mapTeam(m.team1, lgName), b = mapTeam(m.team2, lgName);
      if (exist.has(tkey(m.time, a.name, b.name)) || exist.has(tkey(m.time, m.team1.name, m.team2.name))) continue;
      const rec = { league: mapLeague(m.league) + (ai.hidden ? " x" : ""), title: a.name + " × " + b.name, time: m.time, team1: { name: a.name, flag: a.flag || "" }, team2: { name: b.name, flag: b.flag || "" }, extra: false, channels: tpl ? tpl.channels.map(c => ({ name: c.name, url: c.url })) : [] };
      list.push(rec); exist.add(tkey(rec.time, a.name, b.name)); added.push(rec);
    }
  }
  out.imported = added.map(m => ({ title: matchesTitle(m), time: m.time }));
  if (!added.length) { if (!dry) await matchesMarkSeen(env, key); return; }
  if (dry) return;
  try {
    list.sort((x, y) => String(x.time).localeCompare(String(y.time)));
    await matchesSave(env, list, cur.sha, "Auto-import " + added.length + " match(es) from source", MATCHES_FILES.league);
    await matchesMarkSeen(env, key);
  } catch (e) { out.errors.push("الجلب التلقائي: " + (e.status === 409 ? "الملف تغيّر أثناء الحفظ، ستتم إعادة المحاولة" : e.message)); out.imported = []; }
}
async function matchesRunCron(env, dry) {
  const out = { at: matchesCairoNow(), dry: Boolean(dry), imported: [], published: [], alerts: [], errors: [], telegram: matchesTelegramReady(env) };
  const now = matchesMs(out.at);
  const { config } = await matchesLoadConfig(env);
  try { await matchesAutoImport(env, config, dry, out); } catch (e) { out.errors.push("الجلب التلقائي: " + (e && e.message)); }
  const all = [];
  for (const file of Object.values(MATCHES_FILES)) {
  let cur;
  try { cur = await matchesReadFile(env, null, file, true); } catch (e) { out.errors.push(file + ": " + e.message); continue; }
  if (!cur || !Array.isArray(cur.data)) continue;
  let list = cur.data;
  // 1) نشر تلقائي
  if (config.autoPublish.enabled) {
    const windowMs = Number(config.autoPublish.hoursBefore) * 3600e3;
    const changed = [];
    const next = list.map(m => {
      if (!matchesIsHidden(m)) return m;
      const st = matchesMs(m.time);
      if (!(st - now <= windowMs && now - st <= 3 * 3600e3)) return m;
      changed.push(m);
      return { ...m, league: String(m.league).replace(/\s+x\s*$/i, "") };
    });
    if (changed.length) {
      out.published.push(...changed.map(m => ({ title: matchesTitle(m) + (file === MATCHES_FILES.national ? " (منتخبات)" : ""), time: m.time })));
      if (!dry) {
        try { await matchesSave(env, next, cur.sha, "Auto-publish " + changed.length + " match(es) before kickoff", file); list = next; }
        catch (e) {
          if (e.status === 409) { // الملف تغيّر: أعد القراءة مرة واحدة
            cur = await matchesReadFile(env, null, file);
            const retry = cur.data.map(m => { const hit = changed.some(c => c.time === m.time && matchesTitle(c) === matchesTitle(m)); return hit && matchesIsHidden(m) ? { ...m, league: String(m.league).replace(/\s+x\s*$/i, "") } : m; });
            try { await matchesSave(env, retry, cur.sha, "Auto-publish " + changed.length + " match(es) before kickoff", file); list = retry; } catch (e2) { out.errors.push(e2.message); }
          } else out.errors.push(e.message);
        }
      } else list = next;
    }
  }
  all.push(...list);
  }
  // 2) تنبيهات
  if (config.alerts.enabled) {
    const horizon = Number(config.alerts.minutesBefore) * 60e3;
    const msgs = [];
    for (const m of all) {
      const st = matchesMs(m.time);
      if (!(st > now && st - now <= horizon)) continue;
      if (config.alerts.noChannels && !(m.channels || []).length) {
        const key = "nochan|" + m.time + "|" + matchesTitle(m);
        msgs.push({ key, text: "⚠️ <b>مباراة بدون قنوات</b>\n" + matchesEsc(matchesTitle(m)) + "\n🕒 " + matchesEsc(String(m.time).slice(11, 16)) + " (بتوقيت القاهرة) — بعد " + Math.round((st - now) / 60e3) + " دقيقة" });
      }
    }
    if (out.published.length && !dry) {
      const key = "pub|" + out.at.slice(0, 13) + "|" + out.published.map(p => p.time).join(",");
      msgs.push({ key, text: "✅ <b>نُشرت تلقائيًا في التطبيق</b>\n" + out.published.map(p => "• " + matchesEsc(p.title) + " — " + matchesEsc(String(p.time).slice(11, 16))).join("\n") });
    }
    for (const m of msgs) {
      out.alerts.push(m.text.split("\n")[0].replace(/<[^>]+>/g, "") + " — " + m.key.split("|").slice(-1)[0]);
      if (dry) continue;
      if (!matchesTelegramReady(env)) { if (!out.errors.includes("TELEGRAM غير مضبوط")) out.errors.push("TELEGRAM غير مضبوط"); continue; }
      if (await matchesSeen(env, m.key)) { out.alerts.pop(); continue; }
      try { await matchesTelegram(env, m.text); await matchesMarkSeen(env, m.key); } catch (e) { out.errors.push(e.message); }
    }
  }
  if (!dry) await matchesStoreLastRun(env, out);
  return out;
}

// ------------------------------------------------------------
// جلب مباريات اليوم من ysscores (الأسماء والشعارات بالعربي)
// ------------------------------------------------------------
const MATCHES_SRC_BASE = "https://api-ar.ysscores.com/api/matches/matches_date_get/";
const MATCHES_SRC_LOGO = "https://imgs.ysscores.com/teams/128/";
function matchesSrcLogo(img) {
  const f = String(img || "").trim();
  if (!f) return "";
  if (/^https?:\/\//i.test(f)) return f;
  return MATCHES_SRC_LOGO + (/\.(png|jpe?g|webp|svg)$/i.test(f) ? f : f + ".png");
}
const MATCHES_SRC_FALLBACK_IDS = '["99376","408340"]/[]/["8633"]';
function matchesCairoOffsetMin(date) {
  try {
    const d = new Date(date + "T12:00:00Z");
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Cairo", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(d).map(x => [x.type, x.value]));
    return (Number(p.hour) - 12) * 60 + Number(p.minute);
  } catch { return 120; }
}
function matchesCairoStamp(ms) {
  const d = new Date(ms);
  if (isNaN(d)) return "";
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Cairo", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(d).map(x => [x.type, x.value]));
  return p.year + "-" + p.month + "-" + p.day + "T" + (p.hour === "24" ? "00" : p.hour) + ":" + p.minute + ":00";
}
const MATCHES_TV_NAME_KEYS = ["title", "name", "title_ar", "name_ar", "channel_name", "channel_title", "channel", "ar_title", "text", "label"];
function matchesTvFlatten(v, out, depth) {
  if (depth > 3 || v == null) return;
  if (typeof v === "string") { const t = v.trim(); if (t && !/^https?:\/\//i.test(t) && !/^\d+$/.test(t)) out.push({ name: t, image: "" }); return; }
  if (Array.isArray(v)) { v.forEach(x => matchesTvFlatten(x, out, depth + 1)); return; }
  if (typeof v === "object") {
    const nk = MATCHES_TV_NAME_KEYS.find(k => typeof v[k] === "string" && v[k].trim() && !/^https?:\/\//i.test(v[k]));
    if (nk) { const im = v.image || v.logo || v.icon; out.push({ name: v[nk].trim(), image: typeof im === "string" ? im : "" }); return; }
    for (const k of Object.keys(v)) { if (typeof v[k] === "object") matchesTvFlatten(v[k], out, depth + 1); }
  }
}
function matchesSrcTvKeys(m) { return Object.keys(m || {}).filter(k => /chan|tv|broadcast|comm/i.test(k)); }
function matchesSrcTv(m) {
  const found = [];
  for (const k of matchesSrcTvKeys(m)) matchesTvFlatten(m[k], found, 0);
  const seen = new Set();
  return found.filter(x => x.name && !seen.has(x.name) && seen.add(x.name));
}
async function matchesSrcGet(path) {
  const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), 9000);
  try {
    const res = await fetch(MATCHES_SRC_BASE + path, { headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0 SUPER-TV-Admin" }, signal: ctl.signal });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const j = await res.json();
    if (!j || !Array.isArray(j.data)) throw new Error("شكل الرد غير متوقع");
    return j.data;
  } finally { clearTimeout(tm); }
}
async function matchesSrcDay(day, off) {
  const tries = [day + "/[]/[]/[]/D/" + off, day + "/" + MATCHES_SRC_FALLBACK_IDS + "/D/" + off];
  let data = null, err = "";
  for (const t of tries) {
    try { const d = await matchesSrcGet(t.replace(/\[/g, "%5B").replace(/\]/g, "%5D").replace(/"/g, "%22")); if (d.length) { data = d; break; } data = data || d; }
    catch (e) { err = e && e.name === "AbortError" ? "انتهت المهلة" : String(e && e.message || e); }
  }
  return { data, err };
}
async function matchesFetchSource(date) {
  const off = matchesCairoOffsetMin(date);
  const next = new Date(Date.parse(date + "T00:00:00Z") + 864e5).toISOString().slice(0, 10);
  const [r1, r2] = await Promise.all([matchesSrcDay(date, off), matchesSrcDay(next, off)]);
  if (r1.data === null && r2.data === null) throw Object.assign(new Error("تعذّر قراءة المصدر: " + (r1.err || r2.err)), { status: 502 });
  const seen = new Set(), data = [];
  for (const m of [...(r1.data || []), ...(r2.data || [])]) { const k = m.match_id || JSON.stringify(m); if (!seen.has(k)) { seen.add(k); data.push(m); } }
  const matches = [];
  for (const m of data) {
    const h = m.home_team || {}, a = m.away_team || {};
    if (!h.title || !a.title) continue;
    // نعتمد على الـ timestamp (UTC) ونحوّله لتوقيت القاهرة، لأن match_time يأتي بتوقيت المصدر (السعودية)
    const ts = Number(m.match_timestamp);
    const time = ts > 0 ? matchesCairoStamp(ts * 1000) : (m.match_date && m.match_time ? m.match_date + "T" + String(m.match_time).slice(0, 8) : "");
    if (!time || time.slice(0, 10) !== date) continue;
    matches.push({
      id: String(m.match_id || ""),
      league: String((m.championship && m.championship.title) || "").trim() || "بدون بطولة",
      time,
      live: Number(m.live) === 1,
      status: m.status == null ? null : Number(m.status),
      score: (m.home_scores != null && m.away_scores != null && m.home_scores !== "" && m.away_scores !== "") ? { h: Number(m.home_scores), a: Number(m.away_scores) } : null,
      minute: m.score_time != null ? String(m.score_time) : "",
      tv: matchesSrcTv(m),
      team1: { name: String(h.title).trim(), flag: matchesSrcLogo(h.image) },
      team2: { name: String(a.title).trim(), flag: matchesSrcLogo(a.image) }
    });
  }
  matches.sort((x, y) => x.time.localeCompare(y.time));
  const lg = new Map(); matches.forEach(m => lg.set(m.league, (lg.get(m.league) || 0) + 1));
  const keys = new Set(); let raw = "", withRaw = 0;
  for (const m of data) for (const k of matchesSrcTvKeys(m)) { keys.add(k); const v = m[k]; if (v != null && !(Array.isArray(v) && !v.length) && v !== "") { withRaw++; if (!raw) raw = JSON.stringify(v).slice(0, 300); } }
  const tvInfo = { keys: [...keys], total: matches.length, withTv: matches.filter(x => x.tv.length).length, rawFields: withRaw, sample: raw };
  return { leagues: [...lg.entries()].map(([label, count]) => ({ label, count })), matches, offset: off, tvInfo };
}

async function matchesAdminApi(request, env, url) {
  const p = url.pathname, method = request.method;
  try {
    if (p === "/api/admin/matches/config" && method === "GET") {
      const { config, sha } = await matchesLoadConfig(env);
      return json({ config, sha, lastRun: await matchesLoadLastRun(env), telegram: matchesTelegramReady(env) });
    }
    if (p === "/api/admin/matches/config" && method === "POST") {
      let body;
      try { body = await request.json(); } catch { return json({ error: "JSON غير صالح" }, 400); }
      const cfg = body && body.config;
      const err = validateMatchesConfig(cfg);
      if (err) return json({ error: err }, 400);
      const cur = await matchesLoadConfig(env);
      const base = request.headers.get("X-Base-Sha");
      if (base && cur.sha && base !== cur.sha) return json({ error: "تم تعديل الإعدادات من مكان آخر. حدّث الصفحة ثم أعد المحاولة.", currentSha: cur.sha }, 409);
      const clean = matchesNormalizeConfig(cfg);
      const saved = await matchesSave(env, clean, cur.sha, "Update matches config from SUPER LIVE TV Admin", MATCHES_CONFIG_PATH);
      return json({ status: "ok", message: "تم حفظ الإعدادات", sha: saved.sha });
    }
    if (p === "/api/admin/matches/run" && method === "POST") {
      let body = {};
      try { body = await request.json(); } catch {}
      return json(await matchesRunCron(env, body && body.dry !== false));
    }
    if (p === "/api/admin/matches/telegram-test" && method === "POST") {
      await matchesTelegram(env, "✅ <b>SUPER LIVE TV</b>\nتنبيهات المباريات شغالة.");
      return json({ status: "ok", message: "أُرسلت رسالة تجريبية إلى Telegram" });
    }
    if (p === "/api/admin/matches/source" && method === "GET") {
      const date = url.searchParams.get("date") || matchesCairoNow().slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: "تاريخ غير صالح" }, 400);
      return json({ date, ...(await matchesFetchSource(date)) });
    }
    if (p === "/api/admin/matches" && method === "GET") {
      const { data, sha } = await matchesReadFile(env, null, matchesFileOf(url));
      return json({ matches: data, sha });
    }
    if (p === "/api/admin/matches" && method === "POST") {
      let body;
      try { body = await request.json(); } catch { return json({ error: "JSON غير صالح" }, 400); }
      const list = Array.isArray(body) ? body : body && body.matches;
      const err = validateMatches(list);
      if (err) return json({ error: err }, 400);
      const file = matchesFileOf(url);
      const cur = await matchesReadFile(env, null, file);
      const base = request.headers.get("X-Base-Sha");
      if (base && base !== cur.sha) return json({ error: "تم تعديل الجدول من مكان آخر بعد تحميله. حدّث الصفحة ثم أعد التعديل.", currentSha: cur.sha }, 409);
      const saved = await matchesSave(env, list, cur.sha, body && body.message, file);
      return json({ status: "ok", message: "تم حفظ جدول المباريات في GitHub", sha: saved.sha, commit: saved.commit, count: list.length });
    }
    if (p === "/api/admin/matches/history" && method === "GET") {
      const sha = url.searchParams.get("sha");
      if (sha) {
        if (!/^[0-9a-f]{7,40}$/i.test(sha)) return json({ error: "رقم نسخة غير صالح" }, 400);
        const { data } = await matchesReadFile(env, sha, matchesFileOf(url));
        return json({ matches: data, sha });
      }
      const res = await matchesGh(env, "/commits?path=" + encodeURIComponent(matchesFileOf(url)) + "&sha=" + MATCHES_GH.branch + "&per_page=30");
      if (!res.ok) return json({ error: "تعذر قراءة السجل: " + res.status }, 502);
      const rows = await res.json();
      return json({ commits: rows.map(c => ({ sha: c.sha, message: (c.commit.message || "").split("\n")[0], date: c.commit.author && c.commit.author.date, author: c.commit.author && c.commit.author.name })) });
    }
    if (p === "/api/admin/matches/restore" && method === "POST") {
      let body;
      try { body = await request.json(); } catch { return json({ error: "JSON غير صالح" }, 400); }
      const sha = String(body && body.sha || "");
      if (!/^[0-9a-f]{7,40}$/i.test(sha)) return json({ error: "رقم نسخة غير صالح" }, 400);
      const file = matchesFileOf(url);
      const old = await matchesReadFile(env, sha, file);
      const err = validateMatches(old.data);
      if (err) return json({ error: "النسخة المختارة غير صالحة: " + err }, 400);
      const cur = await matchesReadFile(env, null, file);
      const saved = await matchesSave(env, old.data, cur.sha, "Restore matches to " + sha.slice(0, 7) + " from SUPER LIVE TV Admin", file);
      return json({ status: "ok", message: "تم استرجاع النسخة " + sha.slice(0, 7), sha: saved.sha, commit: saved.commit });
    }
  } catch (e) {
    return json({ error: e.message || "خطأ غير متوقع" }, e.status || 500);
  }
  return null;
}

// ============================================================
// VIEWER INCREMENT
// ============================================================

function incrementViewer(
  id
) {

  try {

    const old =
      VIEWERS_MEMORY.get(
        String(id)
      );

    const now =
      Date.now();

    if (
      !old ||
      !old.resetAt ||
      old.resetAt <= now
    ) {

      VIEWERS_MEMORY.set(
        String(id),
        {

          count: 1,

          resetAt:
            now + 60 * 1000,

          lastActivity:
            now

        }
      );

      return;

    }

    old.count += 1;

    old.lastActivity =
      now;

    VIEWERS_MEMORY.set(
      String(id),
      old
    );

  } catch (e) {

    console.error(
      "VIEWER MEMORY ERROR:",
      e
    );

  }

}

// ============================================================
// VIEWERS API
// ============================================================

async function viewersApi(
  request,
  env,
  url
) {

  const id =
    url.searchParams.get(
      "id"
    );

  if (!id) {

    return json(
      {
        error:
          "Missing id"
      },
      400
    );

  }

  const key =
    String(id);

  const data =
    VIEWERS_MEMORY.get(
      key
    );

  return json({

    [id]:
      data?.count || 0

  });

}

// ============================================================
// STATIC ASSETS
// ============================================================

async function serveAsset(
  request,
  env
) {

  if (!env.ASSETS) {

    return text(
      "Assets binding not configured",
      500
    );

  }

  return env.ASSETS.fetch(
    request
  );

}

// ============================================================
// MAIN WORKER
// ============================================================

function classifyViewerDevice(ua) {
  const s = String(ua || "").toLowerCase();
  // The official AppCreator24 app uses a custom User-Agent instead of a normal Android UA.
  if (/stvnew2026|stv2026|2026stv/.test(s)) return "Android (تطبيق SUPER LIVE TV)";
  if (/android|dalvik|exoplayer|stagefright/.test(s)) return "Android";
  if (/iphone|ipad|ipod|cfnetwork|applecoremedia/.test(s)) return "iPhone / iPad";
  if (/tizen|webos|smart-?tv|hbbtv|bravia|roku|aftb|fire ?tv/.test(s)) return "Smart TV";
  if (/windows/.test(s)) return "Windows";
  if (/macintosh|mac os/.test(s)) return "macOS";
  if (/linux/.test(s)) return "Linux";
  return "غير معروف";
}
function foreignPlayerInUA(s) {
  s = String(s || "").toLowerCase();
  const m = s.match(/vlc|kodi|iptv smarters|smarters|tivimate|ott navigator|ottplayer|ffmpeg|lavf|libav|curl|wget|python|postman|axios|node-fetch|go-http|aiohttp|httpie|gstreamer|mpv|potplayer|perfect player|gse|vidaa/);
  if (!m) return "";
  const map = { vlc: "VLC", kodi: "Kodi", smarters: "IPTV Smarters", "iptv smarters": "IPTV Smarters", tivimate: "TiviMate", ffmpeg: "FFmpeg", lavf: "FFmpeg", libav: "FFmpeg", curl: "curl", wget: "wget", python: "Python", postman: "Postman", mpv: "mpv", potplayer: "PotPlayer" };
  return map[m[0]] || m[0];
}
function classifyViewerApp(ua) {
  const s = String(ua || "").toLowerCase();
  // Recognize the app's configured security User-Agent.
  // مشغّل/أداة غريبة تضع User-Agent تطبيقك داخل نصها: غالبًا نسخة مقلَّدة
  const foreign = foreignPlayerInUA(s);
  if (/stvnew2026|stv2026|2026stv/.test(s)) return foreign ? "⚠ " + foreign + " (يحمل UA تطبيقك)" : "SUPER LIVE TV";
  if (/vlc/.test(s)) return "VLC";
  if (/iptv smarters|smarters/.test(s)) return "IPTV Smarters";
  if (/tivimate/.test(s)) return "TiviMate";
  if (/kodi/.test(s)) return "Kodi";
  if (/ott navigator|ottplayer/.test(s)) return "OTT Player";
  if (/exoplayer/.test(s)) return "مشغّل يعتمد ExoPlayer";
  if (/stagefright/.test(s)) return "مشغّل Android";
  if (/okhttp|dalvik/.test(s)) return "تطبيق Android (غير محدد)";
  if (/chrome|firefox|safari|edg\//.test(s)) return "متصفح";
  return "غير معروف";
}

// Durable Object-backed viewer sessions and persistent block list. No KV writes.
export class ViewerTracker {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const now = Date.now();
    const ACTIVE_MS = 2 * 60 * 1000;

    if (url.pathname === "/block" && request.method === "POST") {
      let body; try { body = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
      const sessionId = String(body.sessionId || "");
      if (!/^[a-f0-9]{64}$/i.test(sessionId)) return json({ error: "Invalid sessionId" }, 400);
      const viewer = await this.state.storage.get("viewer:" + sessionId);
      const record = { sessionId, ip: String(viewer?.ip || ""), ua: String(viewer?.ua || ""),
        device: classifyViewerDevice(viewer?.ua || ""), app: classifyViewerApp(viewer?.ua || ""),
        ch: String(viewer?.ch || ""), country: String(viewer?.country || ""), city: String(viewer?.city || ""),
        org: String(viewer?.org || ""), blockedAt: Number(body.now) || now, note: String(body.note || "").slice(0, 200) };
      await this.state.storage.put("blocked:" + sessionId, record);
      return json({ status: "ok", blocked: true });
    }
    if (url.pathname === "/unblock" && request.method === "POST") {
      let body; try { body = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
      const sessionId = String(body.sessionId || "");
      if (!/^[a-f0-9]{64}$/i.test(sessionId)) return json({ error: "Invalid sessionId" }, 400);
      await this.state.storage.delete("blocked:" + sessionId);
      return json({ status: "ok", blocked: false });
    }
    if (url.pathname === "/blocked" && request.method === "GET") {
      const all = await this.state.storage.list({ prefix: "blocked:", limit: 2000 });
      const blocked = [...all.values()].sort((a, b) => Number(b.blockedAt) - Number(a.blockedAt));
      return json({ status: "ok", blocked, count: blocked.length });
    }
    if (url.pathname === "/is-blocked" && request.method === "POST") {
      let body; try { body = await request.json(); } catch { return json({ blocked: false }, 400); }
      const sessionId = String(body.sessionId || "");
      if (!/^[a-f0-9]{64}$/i.test(sessionId)) return json({ blocked: false });
      const record = await this.state.storage.get("blocked:" + sessionId);
      return json({ blocked: Boolean(record), record: record || null });
    }

    if (url.pathname === "/heartbeat" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
      const sessionId = String(body.sessionId || "");
      const channelId = String(body.channelId || "");
      if (!/^[a-f0-9]{64}$/i.test(sessionId)) {
        return json({ error: "Invalid session data" }, 400);
      }

      const blocked = await this.state.storage.get("blocked:" + sessionId);
      if (blocked) return json({ error: "الجهاز محظور", blocked: true }, 403);
      const key = "viewer:" + sessionId;
      const existing = await this.state.storage.get(key);
      // Segment requests refresh activity but do not create an unknown session.
      if (!channelId && !existing) return json({ status: "ignored", reason: "session-not-found" });
      // Avoid repeated Durable Object storage work. Refresh at most once per
      // 60 seconds unless the viewer switches channels.
      if (existing &&
          (!channelId || channelId === String(existing.ch || "")) &&
          now - Number(existing.lastSeen || 0) < 60000) {
        return json({ status: "ok", throttled: true });
      }
      const previousLastSeen = Number(existing?.lastSeen || 0);
      const gapMs = previousLastSeen > 0 ? now - previousLastSeen : 0;
      const isNewVisit = !existing || gapMs > ACTIVE_MS;
      // Accumulate only verified heartbeat intervals. A long disconnect is never
      // counted as watching time; a single gap contributes at most 30 seconds.
      const creditedMs = existing && gapMs >= 15000 && gapMs <= ACTIVE_MS
        ? Math.min(gapMs, 30000)
        : 0;
      const watchedMs = Math.max(0, Number(existing?.watchedMs || 0)) + creditedMs;
      const sessionWatchedMs = (isNewVisit ? 0 : Math.max(0, Number(existing?.sessionWatchedMs || 0))) + creditedMs;
      const dateKey = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(Number(body.now) || now));
      const record = {
        sessionId,
        ip: String(body.ip || existing?.ip || ""),
        ua: String(body.ua || existing?.ua || "").slice(0, 512),
        device: classifyViewerDevice(body.ua || existing?.ua || ""),
        app: classifyViewerApp(body.ua || existing?.ua || ""),
        ch: channelId || existing?.ch,
        firstSeen: existing?.firstSeen || Number(body.now) || now,
        sessionStartedAt: isNewVisit ? (Number(body.now) || now) : (Number(existing?.sessionStartedAt) || Number(body.now) || now),
        watchedMs,
        sessionWatchedMs,
        // Throttle durable writes to once every 60 seconds per viewer session.
        lastSeen: existing &&
          (!channelId || channelId === String(existing.ch || "")) &&
          now - Number(existing.lastSeen || 0) < 60000
          ? existing.lastSeen
          : (Number(body.now) || now),
        lastSeenDate: dateKey,
        country: String(body.country || existing?.country || "").slice(0, 80),
        city: String(body.city || existing?.city || "").slice(0, 100),
        org: String(body.org || existing?.org || "").slice(0, 160),
        name: channelId,
        group: ""
      };
      record.visitCount = Number(existing?.visitCount || 0) + (isNewVisit ? 1 : 0);
      record.channelsSeen = Array.isArray(existing?.channelsSeen) ? existing.channelsSeen : [];
      if (channelId && !record.channelsSeen.includes(channelId)) record.channelsSeen.push(channelId);
      record.channelsSeen = record.channelsSeen.slice(-100);
      await this.state.storage.put(key, record);
      if (isNewVisit) {
        const visitKey = "visit:" + String(Number(body.now) || now).padStart(13, "0") + ":" + sessionId;
        await this.state.storage.put(visitKey, {
          sessionId, at: Number(body.now) || now, date: dateKey, channelId: channelId || existing?.ch || "",
          ip: record.ip, ua: record.ua, device: record.device, app: record.app,
          country: record.country, city: record.city, org: record.org
        });
      }
      if (!existing || existing.lastSeenDate !== dateKey) {
        await this.state.storage.put("day:" + dateKey + ":" + sessionId, { sessionId, date: dateKey });
      }
      return json({ status: "ok", newVisit: isNewVisit });
    }

    if (url.pathname === "/history" && request.method === "GET") {
      const all = await this.state.storage.list({ prefix: "viewer:", limit: 10000 });
      const blockedAll = await this.state.storage.list({ prefix: "blocked:", limit: 2000 });
      const blocked = [...blockedAll.values()].sort((a, b) => Number(b.blockedAt) - Number(a.blockedAt));
      const blockedIds = new Set(blocked.map(v => String(v.sessionId)));
      const viewers = [...all.values()].filter(v => v && v.sessionId)
        .map(v => ({ ...v, blocked: blockedIds.has(String(v.sessionId)) }))
        .sort((a, b) => Number(b.lastSeen || 0) - Number(a.lastSeen || 0));
      const limit = Math.max(1, Math.min(2000, Number(url.searchParams.get("limit")) || 500));
      const visits = await this.state.storage.list({ prefix: "visit:", limit: 10000 });
      const nowMs = Date.now(), dayMs = 24 * 60 * 60 * 1000;
      const cairoDateKey = (value) => new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(value));
      const todayKey = cairoDateKey(nowMs);
      const [year, month, day] = todayKey.split("-").map(Number);
      const todayUtc = Date.UTC(year, month - 1, day);
      const yesterdayKey = new Date(todayUtc - dayMs).toISOString().slice(0, 10);
      const weekKeys = new Set(Array.from({ length: 7 }, (_, i) => new Date(todayUtc - i * dayMs).toISOString().slice(0, 10)));
      const monthKeys = new Set(Array.from({ length: 30 }, (_, i) => new Date(todayUtc - i * dayMs).toISOString().slice(0, 10)));
      let todayVisits = 0, yesterdayVisits = 0, weekVisits = 0, monthVisits = 0;
      const todayUnique = new Set(), yesterdayUnique = new Set(), weekUnique = new Set(), monthUnique = new Set();
      const activityHeatmap = Array.from({ length: 7 }, () => Array(24).fill(0));
      for (const v of visits.values()) {
        const at = Number(v.at || 0);
        const dateKey = v.date || (at > 0 ? cairoDateKey(at) : "");
        if (dateKey === todayKey) { todayVisits++; todayUnique.add(v.sessionId); }
        if (dateKey === yesterdayKey) { yesterdayVisits++; yesterdayUnique.add(v.sessionId); }
        if (weekKeys.has(dateKey)) { weekVisits++; weekUnique.add(v.sessionId); }
        if (monthKeys.has(dateKey)) { monthVisits++; monthUnique.add(v.sessionId); }
        if (at > 0 && at <= nowMs) {
          const date = new Date(at);
          activityHeatmap[date.getUTCDay()][date.getUTCHours()]++;
        }
      }
      const dailyKeys = await this.state.storage.list({ prefix: "day:" + todayKey + ":", limit: 10000 });
      const yesterdayKeys = await this.state.storage.list({ prefix: "day:" + yesterdayKey + ":", limit: 10000 });
      const weekDaily = await this.state.storage.list({ prefix: "day:", limit: 10000 });
      const dailyUnique = new Set(Array.from(dailyKeys.values(), v => v.sessionId));
      const yesterdayDailyUnique = new Set(Array.from(yesterdayKeys.values(), v => v.sessionId));
      for (const v of weekDaily.values()) if (weekKeys.has(v.date)) weekUnique.add(v.sessionId);
      for (const v of weekDaily.values()) if (monthKeys.has(v.date)) monthUnique.add(v.sessionId);
      return json({
        status: "ok", totalHistoricalViewers: viewers.length, totalVisits: visits.size,
        todayVisits, yesterdayVisits, weekVisits, monthVisits,
        todayUniqueViewers: Math.max(todayUnique.size, dailyUnique.size),
        yesterdayUniqueViewers: Math.max(yesterdayUnique.size, yesterdayDailyUnique.size),
        weekUniqueViewers: weekUnique.size, monthUniqueViewers: monthUnique.size,
        statsTimezone: "Africa/Cairo",
        activityHeatmap, activityHeatmapTimezone: "UTC",
        viewers: viewers.slice(0, limit).map(v => ({...v, device: v.device || classifyViewerDevice(v.ua), app: v.app || classifyViewerApp(v.ua)})),
        blocked, blockedCount: blocked.length,
        timestamp: new Date().toISOString()
      });
    }

    if (url.pathname === "/list" && request.method === "GET") {
      const all = await this.state.storage.list({ prefix: "viewer:", limit: 2000 });
      const blockedAll = await this.state.storage.list({ prefix: "blocked:", limit: 2000 });
      const blocked = [...blockedAll.values()].sort((a, b) => Number(b.blockedAt) - Number(a.blockedAt));
      const blockedIds = new Set(blocked.map(v => String(v.sessionId)));
      const viewers = [];
      for (const [, v] of all) {
        if (!v || now - Number(v.lastSeen || 0) > ACTIVE_MS) continue;
        viewers.push({ ...v, blocked: blockedIds.has(String(v.sessionId)) });
      }
      viewers.sort((a, b) => Number(b.lastSeen) - Number(a.lastSeen));
      return json({ serverTime: now, viewers, activeSessions: viewers.length, blocked, blockedCount: blocked.length });
    }

    return json({ error: "Not found" }, 404);
  }
}

export default {

  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      matchesRunCron(env, false).catch(e => console.error("MATCHES CRON ERROR", e && e.message))
    );
  },

  async fetch(
    request,
    env
  ) {

    const url =
      new URL(
        request.url
      );

    // Always serve the latest admin HTML directly and prevent browser/CDN caching.
    // This only affects the admin page; playback routes and KV bindings are unchanged.
    if (
      url.pathname === "/admin" ||
      url.pathname === "/admin/" ||
      url.pathname === "/admin.html"
    ) {
      const assetUrl = new URL(request.url);
      assetUrl.pathname = "/admin.html";
      const assetResponse = await env.ASSETS.fetch(
        new Request(assetUrl.toString(), request)
      );
      const headers = new Headers(assetResponse.headers);
      headers.set("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
      headers.set("Pragma", "no-cache");
      headers.set("Expires", "0");
      return new Response(assetResponse.body, {
        status: assetResponse.status,
        statusText: assetResponse.statusText,
        headers
      });
    }

    // ========================================================
    // CLEAN OLD MEMORY DATA
    // ========================================================

    cleanupRateLimitMemory();

    // ========================================================
    // CORS
    // ========================================================

    if (
      request.method ===
      "OPTIONS"
    ) {

      return new Response(
        null,
        {

          status: 204,

          headers: {

            "Access-Control-Allow-Origin":
              "*",

            "Access-Control-Allow-Methods":
              "GET,POST,OPTIONS",

            "Access-Control-Allow-Headers":
              "*"

          }

        }
      );

    }

    // ========================================================
    // ADMIN API (must be routed before playback endpoints)
    // ========================================================

    if (url.pathname.startsWith("/api/admin/")) {
      return adminApi(request, env, url);
    }

    // ========================================================
    // CHANNELS
    // ========================================================

    if (
      url.pathname ===
      "/api/channels"
    ) {

      return channelsApi(
        request,
        env
      );

    }

    // ========================================================
    // PLAY
    // ========================================================

    if (
      url.pathname ===
      "/api/play.m3u8"
    ) {

      return playApi(
        request,
        env,
        url
      );

    }

    // ========================================================
    // RAW STREAM PASSTHROUGH (FLV / NON-HLS)
    // ========================================================

    if (
      url.pathname ===
      "/api/play.flv"
    ) {

      return playApi(
        request,
        env,
        url,
        true
      );

    }

    // ========================================================
    // HIDDEN HLS PROXY
    // ========================================================

    if (
      url.pathname ===
      "/api/hls"
    ) {

      return hlsApi(
        request,
        env,
        url
      );

    }

    // ========================================================
    // PLAYLIST
    // ========================================================

    if (
      url.pathname ===
      "/api/playlist.m3u"
    ) {

      return playlistApi(
        request,
        env,
        url
      );

    }

    // ========================================================
    // PROXY M3U8
    // ========================================================

    if (
      url.pathname ===
      "/api/proxy.m3u8"
    ) {

      return proxyM3u8Api(
        request,
        env,
        url
      );

    }

    // ========================================================
    // TS
    // ========================================================

    if (
      url.pathname ===
      "/api/ts"
    ) {

      return tsApi(
        request,
        env,
        url
      );

    }

    // ========================================================
    // SAVE
    // ========================================================

    if (
      url.pathname ===
      "/api/save"
    ) {

      return saveApi(
        request,
        env
      );

    }

    // ========================================================
    // VIEWERS
    // ========================================================

    if (
      url.pathname ===
      "/api/viewers"
    ) {

      return viewersApi(
        request,
        env,
        url
      );

    }

    // ========================================================
    // ADMIN
    // ========================================================

    if (
      url.pathname ===
      "/admin"
    ) {

      const adminUrl =
        new URL(
          "/admin.html",
          request.url
        );

      return serveAsset(
        new Request(
          adminUrl,
          request
        ),
        env
      );

    }

    // ========================================================
    // STATIC
    // ========================================================

    return serveAsset(
      request,
      env
    );

  }

};      if (
        preserveDirectSegmentUrls &&
        absoluteUrl.protocol === "http:" &&
        /^37\.49\.\d+\.\d+$/.test(absoluteUrl.hostname)
      ) {
        output.push(absolute);
        continue;
      }

      // SOLO SPORTS uses an independent direct-segment path.
      // Sham Proxy returns a valid manifest with TS segments on 37.49.x.x.
      // Keep those segment URLs for the client player instead of fetching
      // them through this Worker. This does not change ALWAN handling.
      if (
        preserveSoloDirectSegmentUrls &&
        absoluteUrl.protocol === "http:" &&
        /^37\.49\.\d+\.\d+$/.test(absoluteUrl.hostname)
      ) {
        output.push(absolute);
        continue;
      }

      let fetchTarget = absolute;
      if (segmentProxyBase) {
        const proxied = new URL(segmentProxyBase);
        proxied.searchParams.set("url", absolute);
        fetchTarget = proxied.toString();
      }

      const token =
        await createHLSToken(
          env,
          fetchTarget,
          channelHeaders,
          channelId
        );

      output.push(
        `${workerOrigin}${proxyPath}?token=${encodeURIComponent(token)}`
      );

    } catch {

      output.push(
        line
      );

    }

  }

  return output.join(
    "\n"
  );

}

// ============================================================
// REWRITE URI ATTRIBUTES
// ============================================================

async function rewriteURIAttributes(
  env,
  line,
  sourceUrl,
  workerOrigin,
  channelHeaders = {},
  proxyPath = "/api/hls",
  segmentProxyBase = "",
  channelId = ""
) {

  const regex =
    /URI="([^"]+)"/gi;

  const matches =
    [
      ...line.matchAll(
        regex
      )
    ];

  if (
    !matches.length
  ) {

    return line;

  }

  let result =
    line;

  for (
    let i =
      matches.length - 1;
    i >= 0;
    i--
  ) {

    const match =
      matches[i];

    const originalUri =
      match[1];

    try {

      const absolute =
        new URL(
          originalUri,
          sourceUrl
        ).toString();

      let fetchTarget = absolute;
      if (segmentProxyBase) {
        const proxied = new URL(segmentProxyBase);
        proxied.searchParams.set("url", absolute);
        fetchTarget = proxied.toString();
      }

      const token =
        await createHLSToken(
          env,
          fetchTarget,
          channelHeaders,
          channelId
        );

      const replacement =
        `${workerOrigin}${proxyPath}?token=${encodeURIComponent(token)}`;

      result =
        result.slice(
          0,
          match.index + 5
        ) +
        replacement +
        result.slice(
          match.index +
          5 +
          originalUri.length
        );

    } catch {}

  }

  return result;

}


// ============================================================
// LOW-COST VIEWER TRACKING (isolate-local request coalescing)
// ============================================================
// HLS clients request many playlists/segments. Reuse a successful
// tracker result briefly so each segment does not call the Durable Object.
const viewerRequestCache = new Map();
const VIEWER_TRACKER_CACHE_MS = 60000;

async function trackViewerRequest(env, request, channelId = "") {
  if (!env.TRACKER) return false;
  const ip = getClientIP(request);
  const ua = request.headers.get("User-Agent") || "";
  const sessionHash = await sha256(ip + "|" + ua);
  const now = Date.now();
  const cached = viewerRequestCache.get(sessionHash);

  // A channel change must be recorded immediately; ordinary HLS segments
  // reuse the last successful check for up to 60 seconds.
  if (cached && now - cached.at < VIEWER_TRACKER_CACHE_MS &&
      (!channelId || channelId === cached.channelId)) {
    return cached.blocked === true;
  }

  const stub = env.TRACKER.get(env.TRACKER.idFromName("global-viewers"));
  const response = await stub.fetch("https://viewer-tracker/heartbeat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      sessionId: sessionHash,
      ip,
      ua,
      channelId: channelId ? String(channelId) : "",
      firstName: "",
      country: request.cf?.country || "",
      city: request.cf?.city || "",
      org: request.cf?.asOrganization || "",
      now
    })
  });

  if (response.status === 403) return true;
  if (response.ok) {
    viewerRequestCache.set(sessionHash, {
      at: now,
      channelId: channelId ? String(channelId) : (cached?.channelId || "")
    });
    if (viewerRequestCache.size > 5000) {
      for (const [key, value] of viewerRequestCache) {
        if (now - value.at > VIEWER_TRACKER_CACHE_MS * 2) viewerRequestCache.delete(key);
        if (viewerRequestCache.size <= 4000) break;
      }
    }
  }
  return false;
}

// ============================================================
// HLS ENTRY POINT
// ============================================================

async function hlsApi(
  request,
  env,
  url
) {

  const security =
    await securityGuard(
      request,
      env,
      "proxy"
    );

  if (
    !security.allowed
  ) {

    return security.response;

  }

  const token =
    url.searchParams.get(
      "token"
    );

  if (!token) {

    return text(
      "Missing token",
      400
    );

  }

  const decoded =
    await verifyHLSToken(
      env,
      token
    );

  if (!decoded) {

    return text(
      "Invalid or expired token",
      403
    );

  }

  // One coalesced Durable Object call handles both block checking and heartbeat.
  // The short isolate-local cache prevents a DO request for every HLS segment.
  try {
    if (await trackViewerRequest(env, request)) {
      return text("هذا الجهاز محظور من تشغيل البث", 403);
    }
  } catch (viewerError) {
    // Tracking failures must never interrupt playback.
    console.warn("VIEWER_TRACKING_ERROR", String(viewerError.message || viewerError));
  }

  const target =
    decoded.url;

  let targetUrl;

  try {

    targetUrl =
      new URL(
        target
      );

    if (
      targetUrl.protocol !==
        "http:" &&
      targetUrl.protocol !==
        "https:"
    ) {

      return text(
        "Invalid upstream protocol",
        400
      );

    }

  } catch (urlError) {

    if (decoded.channelId === "24") {
      console.warn("HLS24_INVALID_TARGET", JSON.stringify({
        reason: String(urlError.message || urlError).slice(0, 100),
        targetLength: String(target || "").length
      }));
    }

    return text(
      "Invalid upstream URL",
      400
    );

  }

  if (decoded.channelId === "24") {
    console.log("HLS24_REQUEST", JSON.stringify({
      host: targetUrl.hostname,
      pathType: /\.m3u8?(?:$|\/)/i.test(targetUrl.pathname) ? "playlist" :
        /\.(?:ts|m4s|mp4|aac|key)(?:$|\/)/i.test(targetUrl.pathname) ? "media_or_key" : "other",
      rangeRequested: Boolean(request.headers.get("Range")),
      method: request.method
    }));
  }

  try {

    const uaSettings = await getServerUASettings();
    const upstream =
      await fetchUpstream(
        targetUrl.toString(),
        request,
        decoded.headers,
        uaSettings.proxyUA
      );

    const contentType =
      upstream.headers.get(
        "content-type"
      ) || "";

    // Safe diagnostics for failed HLS requests; never log full URLs or tokens.
    if (!upstream.ok) {
      const failureDetails = {
        status: upstream.status,
        host: targetUrl.hostname,
        contentType: contentType.slice(0, 100),
        rangeRequested: Boolean(request.headers.get("Range"))
      };

      // ALWAN segment diagnostics: inspect only a short cloned error body and
      // non-sensitive response metadata. The original upstream body is untouched.
      if (upstream.status === 403 && /^37\.49\.\d+\.\d+$/.test(targetUrl.hostname)) {
        try {
          const hint = (await upstream.clone().text())
            .replace(/<[^>]*>/g, " ")
            .replace(/https?:\/\/[^\s"'<>]+/gi, "[url]")
            .replace(/[^\x20-\x7E\r\n\t]/g, " ")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 160);
          failureDetails.bodyHint = hint;
        } catch {
          failureDetails.bodyHint = "unavailable";
        }
        failureDetails.server = upstream.headers.get("server") || "";
        failureDetails.authChallenge = upstream.headers.get("www-authenticate") || "";
        failureDetails.hasSetCookie = upstream.headers.has("set-cookie");
        failureDetails.finalHost = (() => {
          try { return new URL(upstream.url || targetUrl.toString()).hostname; }
          catch { return ""; }
        })();
      }

      console.warn("HLS_UPSTREAM_FAILURE", JSON.stringify(failureDetails));
      if (decoded.channelId === "24") {
        console.warn("HLS24_UPSTREAM_FAILURE", JSON.stringify(failureDetails));
      }
    }

    // Some providers serve nested HLS playlists through .css URLs.
    // Inspect the response body before deciding to stream it as binary.
    let isHLSManifest =
      isProbablyM3U8(
        upstream.url || targetUrl.toString(),
        contentType
      );

    let detectedManifestBody = null;

    if (!isHLSManifest) {
      const finalUrl = upstream.url || targetUrl.toString();
      let looksLikePlaylist = false;

      try {
        const finalParsed = new URL(finalUrl);
        const requestedParsed = new URL(targetUrl.toString());

        looksLikePlaylist =
          /\.css$/i.test(finalParsed.pathname) ||
          /\.css$/i.test(requestedParsed.pathname) ||
          finalParsed.hostname.toLowerCase().includes("majedcss.site");
      } catch {}

      if (looksLikePlaylist) {
        const candidateBody = await upstream.clone().text();
        const trimmedBody = candidateBody.replace(/^\uFEFF/, "").trimStart();

        if (trimmedBody.startsWith("#EXTM3U")) {
          isHLSManifest = true;
          detectedManifestBody = candidateBody;
        }
      }
    }

    if (isHLSManifest) {

      const body =
        detectedManifestBody !== null
          ? detectedManifestBody
          : await upstream.text();

      const rewritten =
        await rewriteHLSManifest(
          env,
          body,
          upstream.url || targetUrl.toString(),
          url.origin,
          decoded.headers,
          "/api/hls",
          "",
          false,
          decoded.channelId
        );

      console.log(
        "HLS_UPSTREAM_OK",
        JSON.stringify({
          status: upstream.status,
          requestedHost: targetUrl.hostname,
          finalHost: (() => { try { return new URL(upstream.url || targetUrl.toString()).hostname; } catch { return ""; } })(),
          contentType: contentType.slice(0, 100),
          contentLength: upstream.headers.get("content-length") || "",
          kind: "manifest",
          lines: body.split(/\r?\n/).length,
          hasStreamInf: body.includes("#EXT-X-STREAM-INF"),
          hasExtInf: body.includes("#EXTINF"),
          rewrittenLines: rewritten.split(/\r?\n/).filter(line => line.includes("/api/hls?token=")).length
        })
      );

      return new Response(
        rewritten,
        {

          status:
            upstream.status,

          headers: {

            "Content-Type":
              "application/vnd.apple.mpegurl",

            "Access-Control-Allow-Origin":
              "*",

            "Cache-Control":
              "no-store",

            "X-Content-Type-Options":
              "nosniff"

          }

        }
      );

    }

    const headers =
      new Headers();

    if (contentType) {

      headers.set(
        "Content-Type",
        contentType
      );

    }

    const contentLength =
      upstream.headers.get(
        "Content-Length"
      );

    if (contentLength) {

      headers.set(
        "Content-Length",
        contentLength
      );

    }

    const contentRange =
      upstream.headers.get(
        "Content-Range"
      );

    if (contentRange) {

      headers.set(
        "Content-Range",
        contentRange
      );

    }

    const acceptRanges =
      upstream.headers.get(
        "Accept-Ranges"
      );

    if (acceptRanges) {

      headers.set(
        "Accept-Ranges",
        acceptRanges
      );

    }

    headers.set(
      "Access-Control-Allow-Origin",
      "*"
    );

    headers.set(
      "Cache-Control",
      "no-store"
    );

    if (decoded.channelId === "24") {
      console.log("HLS24_MANIFEST_OK", JSON.stringify({
        status: upstream.status,
        host: targetUrl.hostname,
        finalHost: (() => { try { return new URL(upstream.url || targetUrl.toString()).hostname; } catch { return ""; } })(),
        lines: body.split(/\r?\n/).length,
        hasStreamInf: body.includes("#EXT-X-STREAM-INF"),
        hasExtInf: body.includes("#EXTINF"),
        rewrittenLines: rewritten.split(/\r?\n/).filter(line => line.includes("/api/hls?token=")).length
      }));
    }

    if (decoded.channelId === "24") {
      console.log("HLS24_MEDIA_OK", JSON.stringify({
        status: upstream.status,
        host: targetUrl.hostname,
        finalHost: (() => { try { return new URL(upstream.url || targetUrl.toString()).hostname; } catch { return ""; } })(),
        contentType: contentType.slice(0, 100),
        contentLength: contentLength || "",
        rangeRequested: Boolean(request.headers.get("Range"))
      }));
    }

    console.log(
      "HLS_UPSTREAM_OK",
      JSON.stringify({
        status: upstream.status,
        requestedHost: targetUrl.hostname,
        finalHost: (() => { try { return new URL(upstream.url || targetUrl.toString()).hostname; } catch { return ""; } })(),
        contentType: contentType.slice(0, 100),
        contentLength: contentLength || "",
        contentRange: contentRange || "",
        rangeRequested: Boolean(request.headers.get("Range")),
        kind: "media"
      })
    );

    return new Response(
      upstream.body,
      {

        status:
          upstream.status,

        headers

      }
    );

  } catch (e) {

    console.error(
      "HLS PROXY ERROR:",
      e
    );

    return text(
      "HLS Proxy Error",
      500
    );

  }

}

// ============================================================
// PLAY M3U8
// ============================================================

async function playApi(
  request,
  env,
  url,
  forceRaw = false
) {

  try {

    const id =
      url.searchParams.get(
        "id"
      );

    if (!id) {

      return text(
        "Missing id",
        400
      );

    }

    // ========================================================
    // OLD UA
    // ========================================================

    const uaSettings = await getServerUASettings();
    const ua =
      request.headers.get(
        "User-Agent"
      ) || "";

    const lowerUA =
      ua.toLowerCase();

    if (
      lowerUA.includes(
        uaSettings.oldUA.toLowerCase()
      ) ||
      lowerUA.includes(
        "superlivetv"
      )
    ) {

      return Response.redirect(
        FALLBACK_VIDEO,
        302
      );

    }

    // ========================================================
    // SECURITY
    // ========================================================

    const security =
      await securityGuard(
        request,
        env,
        "play"
      );

    if (
      !security.allowed
    ) {

      return security.response;

    }

    // One Durable Object request now checks block status and creates/updates
    // the viewer session together. Tracking errors remain non-blocking for playback.
    try {
      if (await trackViewerRequest(env, request, String(id))) {
        return text("هذا الجهاز محظور من تشغيل البث", 403);
      }
    } catch (viewerError) {
      console.warn("VIEWER_TRACKING_ERROR", String(viewerError.message || viewerError));
    }

    // ========================================================
    // VIEWER
    // ========================================================

    incrementViewer(id);

    // ========================================================
    // ADMIN API
    // ========================================================

    if (url.pathname.startsWith("/api/admin/")) {
      return adminApi(request, env, url);
    }

    // ========================================================
    // CHANNELS
    // ========================================================

    const data =
      await loadChannels(
        env
      );

    let channel =
      null;

    for (
      const group
      of Object.values(
        data
      )
    ) {

      if (
        !Array.isArray(
          group
        )
      ) {

        continue;

      }

      const found =
        group.find(
          ch =>
            String(
              ch.id
            ) ===
            String(
              id
            )
        );

      if (found) {

        channel =
          found;

        break;

      }

    }

    if (!channel) {

      return text(
        "Channel not found",
        404
      );

    }

    if (!channel.url) {

      return text(
        "Channel URL missing",
        404
      );

    }

    // ========================================================
    // SOURCE
    // ========================================================

    let cleanUrl =
      channel.url.split(
        "#"
      )[0];

    // ========================================================
    // CHANNEL HEADERS
    // ========================================================

    let channelHeaders =
      normalizeChannelHeaders(
        channel.headers
      );

    let headers =
      getUpstreamHeaders(
        cleanUrl,
        channelHeaders
      );

    const backupUrl =
      String(channel.backupUrl || "").trim().split("#")[0];
    const backupEnabled =
      !!backupUrl &&
      channel.backupEnabled !== false &&
      backupUrl !== cleanUrl;

    const primaryUrlOrig = cleanUrl;
    const backup2Url =
      String(channel.backup2Url || "").trim().split("#")[0];
    const backup2Enabled =
      !!backup2Url &&
      channel.backup2Enabled !== false &&
      backup2Url !== primaryUrlOrig &&
      backup2Url !== backupUrl;

    let response = null;
    let usingBackup = false;
    let usedThird = false;
    const trail = [];

    // ========================================================
    // FETCH PRIMARY; FALL BACK ONLY ON REQUEST/HTTP FAILURE
    // A new playback request always retries primary first, so
    // recovery needs no KV state and no player URL changes.
    // ========================================================

    try {
      if (String(id) === "b8_FHD") {
        // Inspect only this test channel's first redirect without logging
        // signed URLs, query strings, cookies, or other sensitive values.
        response = await fetch(cleanUrl, {
          redirect: "manual",
          headers
        });
        const redirectStatus = response.status;
        const redirectLocation = response.headers.get("location") || "";
        const hasSetCookie = !!response.headers.get("set-cookie");
        if (redirectStatus >= 300 && redirectStatus < 400 && redirectLocation) {
          let redirectHost = "";
          let redirectProtocol = "";
          try {
            const redirectUrl = new URL(redirectLocation, cleanUrl);
            redirectHost = redirectUrl.hostname;
            redirectProtocol = redirectUrl.protocol;
          } catch {}
          console.log("PLAY_REDIRECT_DIAGNOSTIC", JSON.stringify({
            channelId: String(id),
            redirectStatus,
            redirectHost,
            redirectProtocol,
            hasSetCookie
          }));
          try { await response.body?.cancel(); } catch {}
          response = await fetch(new URL(redirectLocation, cleanUrl).href, {
            redirect: "follow",
            headers
          });
        } else {
          console.log("PLAY_REDIRECT_DIAGNOSTIC", JSON.stringify({
            channelId: String(id),
            redirectStatus,
            hasLocation: !!redirectLocation,
            hasSetCookie
          }));
        }
      } else {
        response = await fetch(cleanUrl, {
          redirect: "follow",
          headers
        });
      }
    } catch (primaryError) {
      if (!backupEnabled && !backup2Enabled) throw primaryError;
      response = null;
      if (backupEnabled) {
      usingBackup = true;
      cleanUrl = backupUrl;
      channelHeaders = normalizeChannelHeaders({
        ...(channel.headers && typeof channel.headers === "object" ? channel.headers : {}),
        ...(channel.backupHeaders && typeof channel.backupHeaders === "object" ? channel.backupHeaders : {})
      });
      headers = getUpstreamHeaders(cleanUrl, channelHeaders);
      trail.push("primary_network_error");
      console.warn("PLAY_FAILOVER", JSON.stringify({
        channelId: String(id),
        reason: "primary_network_error",
        backupHost: (() => { try { return new URL(cleanUrl).hostname; } catch { return ""; } })()
      }));
      try {
        response = await fetch(cleanUrl, {
          redirect: "follow",
          headers
        });
      } catch (backupError) {
        if (!backup2Enabled) throw backupError;
        response = null;
      }
      }
    }

    if (response && !response.ok && backupEnabled && !usingBackup) {
      const primaryStatus = response.status;
      try { if (response.body) await response.body.cancel(); } catch {}
      usingBackup = true;
      cleanUrl = backupUrl;
      channelHeaders = normalizeChannelHeaders({
        ...(channel.headers && typeof channel.headers === "object" ? channel.headers : {}),
        ...(channel.backupHeaders && typeof channel.backupHeaders === "object" ? channel.backupHeaders : {})
      });
      headers = getUpstreamHeaders(cleanUrl, channelHeaders);
      trail.push("primary_http_error");
      console.warn("PLAY_FAILOVER", JSON.stringify({
        channelId: String(id),
        reason: "primary_http_error",
        primaryStatus,
        backupHost: (() => { try { return new URL(cleanUrl).hostname; } catch { return ""; } })()
      }));
      try {
        response = await fetch(cleanUrl, {
          redirect: "follow",
          headers
        });
      } catch (backupError) {
        if (!backup2Enabled) throw backupError;
        response = null;
      }
    }

    // ALWAN 1 (channel 24) uses a PHP entry point. Some PHP endpoints
    // return an HTML page with HTTP 200 instead of an HLS manifest.
    // Treat that as a failed primary source and use its configured backup.
    if (String(id) === "24" && !usingBackup && response && response.ok) {
      let primaryIsHLS = false;
      try {
        const primaryBody = (await response.clone().text())
          .replace(/^\uFEFF/, "")
          .trimStart();
        primaryIsHLS = primaryBody.startsWith("#EXTM3U");
      } catch (primaryInspectError) {
        console.warn("ALWAN1_PRIMARY_INSPECT_FAILED");
      }

      if (!primaryIsHLS && backupEnabled) {
        const primaryStatus = response.status;
        try { if (response.body) await response.body.cancel(); } catch {}
        usingBackup = true;
        cleanUrl = backupUrl;
        channelHeaders = normalizeChannelHeaders({
          ...(channel.headers && typeof channel.headers === "object" ? channel.headers : {}),
          ...(channel.backupHeaders && typeof channel.backupHeaders === "object" ? channel.backupHeaders : {})
        });
        headers = getUpstreamHeaders(cleanUrl, channelHeaders);
        trail.push("primary_php_response_not_hls");
        console.warn("PLAY_FAILOVER", JSON.stringify({
          channelId: String(id),
          reason: "primary_php_response_not_hls",
          primaryStatus,
          backupHost: (() => { try { return new URL(cleanUrl).hostname; } catch { return ""; } })()
        }));
        response = await fetch(cleanUrl, {
          redirect: "follow",
          headers
        });
      }
    }

    // ========================================================
    // THIRD SOURCE: only when primary and first backup both failed
    // (network error or non-OK HTTP). Skipped if no backup2Url.
    // ========================================================

    if (backup2Enabled && (!response || !response.ok)) {
      const prevStatus = response ? response.status : 0;
      try { if (response && response.body) await response.body.cancel(); } catch {}
      usingBackup = true;
      cleanUrl = backup2Url;
      usedThird = true;
      channelHeaders = normalizeChannelHeaders({
        ...(channel.headers && typeof channel.headers === "object" ? channel.headers : {}),
        ...(channel.backup2Headers && typeof channel.backup2Headers === "object" ? channel.backup2Headers : {})
      });
      headers = getUpstreamHeaders(cleanUrl, channelHeaders);
      trail.push("backup_failed_using_backup2");
      console.warn("PLAY_FAILOVER", JSON.stringify({
        channelId: String(id),
        reason: "backup_failed_using_backup2",
        previousStatus: prevStatus,
        backupHost: (() => { try { return new URL(cleanUrl).hostname; } catch { return ""; } })()
      }));
      response = await fetch(cleanUrl, {
        redirect: "follow",
        headers
      });
    }

    if (!response) throw new Error("all sources failed");

    if (usingBackup) {
      try {
        noteFailover(channel, id, trail, usedThird ? "backup2" : "backup", response.status,
          (() => { try { return new URL(cleanUrl).hostname; } catch { return ""; } })());
      } catch {}
      console.log("PLAYBACK_USING_BACKUP", JSON.stringify({
        channelId: String(id),
        backupHost: (() => { try { return new URL(cleanUrl).hostname; } catch { return ""; } })(),
        status: response.status
      }));
    }

    let upstreamTarget =
      {};

    try {

      const responseUrl =
        new URL(
          response.url ||
          cleanUrl
        );

      upstreamTarget = {

        protocol:
          responseUrl.protocol,

        hostname:
          responseUrl.hostname,

        port:
          responseUrl.port ||
          (
            responseUrl.protocol ===
            "https:"
              ? "443"
              : "80"
          )

      };

    } catch {}

    const upstreamContentType =
      response.headers.get("content-type") || "";
    const upstreamContentLength =
      response.headers.get("content-length") || "";
    let finalTargetHost = "";
    try {
      finalTargetHost = new URL(response.url || cleanUrl).hostname;
    } catch {}

    // Diagnostic only: do not consume the response body or alter player behavior.
    console.log(
      "PLAY_UPSTREAM_RESPONSE",
      JSON.stringify({
        status: response.status,
        target: upstreamTarget,
        finalHost: finalTargetHost,
        contentType: upstreamContentType.slice(0, 120),
        contentLength: upstreamContentLength || null,
        redirected: response.redirected
      })
    );
    if (!response.ok) {
      recordAdminEvent({ type: "play_error", channelId: String(id), status: response.status, ok: false, host: finalTargetHost, message: "فشل المصدر أثناء التشغيل" });
    }

    // For this single diagnostic channel, capture a short sanitized error
    // hint from the upstream response without consuming the playback body.
    if (String(id) === "b8_FHD" && !response.ok) {
      try {
        const errorHint = (await response.clone().text())
          .slice(0, 1200)
          .replace(/<[^>]*>/g, " ")
          .replace(/https?:[^\s"'<>]+/gi, "[url]")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 500);
        console.log("PLAY_UPSTREAM_ERROR_HINT", JSON.stringify({
          channelId: String(id),
          status: response.status,
          hint: errorHint
        }));
      } catch (diagnosticError) {
        console.log("PLAY_UPSTREAM_ERROR_HINT", JSON.stringify({
          channelId: String(id),
          status: response.status,
          hintReadFailed: true
        }));
      }
    }

    // If the upstream explicitly reports a tiny body, inspect a clone only.
    // The live response body remains untouched for normal playback.
    const reportedLength = Number(upstreamContentLength);
    if (Number.isFinite(reportedLength) && reportedLength > 0 && reportedLength <= 1024) {
      try {
        const tinyBytes = new Uint8Array(await response.clone().arrayBuffer());
        const tinyHex = Array.from(tinyBytes.slice(0, 64))
          .map(byte => byte.toString(16).padStart(2, "0"))
          .join(" ");
        const tinyText = new TextDecoder()
          .decode(tinyBytes.slice(0, 256))
          .replace(/[^\\x20-\\x7E\\r\\n\\t]/g, ".");
        console.warn(
          "PLAY_UPSTREAM_TINY_BODY",
          JSON.stringify({
            length: tinyBytes.length,
            hex: tinyHex,
            printable: tinyText
          })
        );
      } catch (diagnosticError) {
        console.warn("PLAY_UPSTREAM_TINY_BODY_READ_FAILED");
      }
    }

    if (!response.ok) {

      return text(
        `Upstream error: ${response.status}`,
        response.status
      );

    }

    const contentType =
      response.headers.get(
        "content-type"
      ) || "";

    const finalSourceUrl =
      response.url ||
      cleanUrl;

    // ========================================================
    // RAW STREAM PASSTHROUGH (FLV / OTHER NON-HLS)
    // Dedicated endpoint: /api/play.flv?id=TOD2
    // This forwards the original stream; it does not transcode it.
    // ========================================================

    if (forceRaw) {
      const rawHeaders = new Headers({
        "Content-Type": contentType || "application/octet-stream",
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff"
      });

      for (const headerName of ["content-length", "content-range", "accept-ranges"]) {
        const headerValue = response.headers.get(headerName);
        if (headerValue) rawHeaders.set(headerName, headerValue);
      }

      return new Response(response.body, {
        status: response.status,
        headers: rawHeaders
      });
    }

    // ========================================================
    // DETECT HLS EVEN WHEN THE SOURCE URL ENDS WITH .CSS
    // Some HLS providers expose an M3U8 manifest through a
    // .css URL and require a channel-specific User-Agent.
    // Inspect the body only for CSS-like source URLs so normal
    // binary/video responses can continue streaming untouched.
    // ========================================================

    let isHLSManifest =
      isProbablyM3U8(
        finalSourceUrl,
        contentType
      );

    let detectedManifestBody =
      null;

    if (!isHLSManifest) {

      let sourceLooksLikeCss =
        false;

      try {

        const parsedSource =
          new URL(
            finalSourceUrl
          );

        const parsedRequestedSource =
          new URL(
            cleanUrl
          );

        sourceLooksLikeCss =
          /\.css$/i.test(
            parsedSource.pathname
          ) ||
          /\.css$/i.test(
            parsedRequestedSource.pathname
          ) ||
          /\.php$/i.test(
            parsedSource.pathname
          ) ||
          /\.php$/i.test(
            parsedRequestedSource.pathname
          ) ||
          parsedSource.hostname
            .toLowerCase() ===
            "assets.pushyourcss.world";

      } catch {}

      if (sourceLooksLikeCss) {

        const candidateBody =
          await response.clone().text();

        const trimmedBody =
          candidateBody
            .replace(/^\uFEFF/, "")
            .trimStart();

        if (
          trimmedBody.startsWith(
            "#EXTM3U"
          )
        ) {

          isHLSManifest = true;
          detectedManifestBody =
            candidateBody;

        }

      }

    }

    // ========================================================
    // REWRITE HLS MANIFEST
    // ========================================================

    if (isHLSManifest) {

      const body =
        detectedManifestBody !== null
          ? detectedManifestBody
          : await response.text();

      const rewritten =
        await rewriteHLSManifest(
          env,
          body,
          finalSourceUrl,
          url.origin,
          channelHeaders,
          "/api/hls",
          "",
          ["24", "25", "26"].includes(String(id)),
          String(id)
        );

      return new Response(
        rewritten,
        {

          status: 200,

          headers: {

            "Content-Type":
              "application/vnd.apple.mpegurl",

            "Access-Control-Allow-Origin":
              "*",

            "Cache-Control":
              "no-store",

            "X-Content-Type-Options":
              "nosniff"

          }

        }
      );

    }

    // ========================================================
    // NON M3U8 SOURCE
    // ========================================================

    return new Response(
      response.body,
      {

        status:
          response.status,

        headers: {

          "Content-Type":
            contentType ||
            "application/octet-stream",

          "Access-Control-Allow-Origin":
            "*",

          "Cache-Control":
            "no-store"

        }

      }
    );

  } catch (e) {

    console.error(
      "PLAY ERROR:",
      e
    );

    return text(
      "Server error: " +
      e.message,
      500
    );

  }

}

// ============================================================
// PLAYLIST M3U
// ============================================================

async function playlistApi(
  request,
  env,
  url
) {

  try {

    const data =
      await loadChannels(
        env
      );

    let m3u =
      "#EXTM3U\n";

    const host =
      url.origin;

    for (
      const category
      in data
    ) {

      const channels =
        data[
          category
        ];

      if (
        !Array.isArray(
          channels
        )
      ) {

        continue;

      }

      for (
        const ch
        of channels
      ) {

        m3u +=
          `#EXTINF:-1 tvg-id="${ch.id}" group-title="${category}",${ch.name}\n`;

        m3u +=
          `${host}/api/play.m3u8?id=${encodeURIComponent(ch.id)}\n`;

      }

    }

    return new Response(
      m3u,
      {

        status: 200,

        headers: {

          "Content-Type":
            "application/x-mpegURL",

          "Content-Disposition":
            'attachment; filename="SuperTV.m3u"',

          "Access-Control-Allow-Origin":
            "*",

          "Cache-Control":
            "no-store"

        }

      }
    );

  } catch (e) {

    console.error(
      "PLAYLIST ERROR:",
      e
    );

    return text(
      "Playlist error: " +
      e.message,
      500
    );

  }

}

// ============================================================
// OLD PROXY M3U8
// ============================================================

async function proxyM3u8Api(
  request,
  env,
  url
) {

  const security =
    await securityGuard(
      request,
      env,
      "proxy"
    );

  if (
    !security.allowed
  ) {

    return security.response;

  }

  const target =
    url.searchParams.get(
      "url"
    );

  if (!target) {

    return text(
      "Missing url",
      400
    );

  }

  try {

    const uaSettings = await getServerUASettings();
    const upstream =
      await fetchUpstream(
        target,
        request,
        {},
        uaSettings.proxyUA
      );

    const contentType =
      upstream.headers.get(
        "content-type"
      ) || "";

    if (
      isProbablyM3U8(
        target,
        contentType
      )
    ) {

      const body =
        await upstream.text();

      const rewritten =
        await rewriteHLSManifest(
          env,
          body,
          upstream.url ||
            target,
          url.origin
        );

      return new Response(
        rewritten,
        {

          status:
            upstream.status,

          headers: {

            "Content-Type":
              "application/vnd.apple.mpegurl",

            "Access-Control-Allow-Origin":
              "*",

            "Cache-Control":
              "no-store"

          }

        }
      );

    }

    return new Response(
      upstream.body,
      {

        status:
          upstream.status,

        headers: {

          "Content-Type":
            contentType ||
            "application/octet-stream",

          "Access-Control-Allow-Origin":
            "*",

          "Cache-Control":
            "no-store"

        }

      }
    );

  } catch (e) {

    console.error(
      "PROXY ERROR:",
      e
    );

    return text(
      "Proxy error",
      500
    );

  }

}

// ============================================================
// OLD TS PROXY
// ============================================================

async function tsApi(
  request,
  env,
  url
) {

  const security =
    await securityGuard(
      request,
      env,
      "ts"
    );

  if (
    !security.allowed
  ) {

    return security.response;

  }

  const target =
    url.searchParams.get(
      "url"
    );

  if (!target) {

    return text(
      "Missing url",
      400
    );

  }

  try {

    const upstream =
      await fetchUpstream(
        target,
        request
      );

    return new Response(
      upstream.body,
      {

        status:
          upstream.status,

        headers: {

          "Content-Type":
            upstream.headers.get(
              "content-type"
            ) ||
            "video/mp2t",

          "Access-Control-Allow-Origin":
            "*"

        }

      }
    );

  } catch (e) {

    console.error(
      "TS ERROR:",
      e
    );

    return text(
      "TS Proxy Error",
      500
    );

  }

}

// ============================================================
// SAVE API
// ============================================================
//
// KV يستخدم هنا فقط للحفظ الإداري.
// تشغيل القنوات لا يستخدم KV.
// ============================================================

async function saveApi(
  request,
  env
) {

  const security =
    await securityGuard(
      request,
      env,
      "save"
    );

  if (
    !security.allowed
  ) {

    return security.response;

  }

  if (
    request.method !==
    "POST"
  ) {

    return json(
      {
        error:
          "Method not allowed"
      },
      405
    );

  }

  try {

    const body =
      await request.json();

    if (!env.DATA_KV) {

      return json(
        {
          error:
            "DATA_KV is not configured"
        },
        500
      );

    }

    await env.DATA_KV.put(
      "channels",
      JSON.stringify(
        body
      )
    );

    // تحديث Memory Cache فقط
    CHANNELS_MEMORY_CACHE =
      body;

    CHANNELS_MEMORY_CACHE_TIME =
      Date.now();

    return json(
      {
        status:
          "ok"
      }
    );

  } catch (e) {

    console.error(
      "SAVE ERROR:",
      e
    );

    return json(
      {
        error:
          e.message
      },
      500
    );

  }

}

// ============================================================
// ADMIN API (ADMIN_SECRET + GITHUB_TOKEN)
// Channel edits are committed to channels.json on GitHub.
// No KV reads/writes are used by the admin dashboard.
// ============================================================

function adminAuthorized(request, env) {
  const expected = env.ADMIN_SECRET || "";
  const supplied = request.headers.get("X-Admin-Key") || "";
  return Boolean(expected && supplied && supplied === expected);
}

function validateChannelsData(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  let total = 0;
  for (const [group, items] of Object.entries(data)) {
    if (!group.trim() || !Array.isArray(items)) return false;
    for (const ch of items) {
      total++;
      if (!ch || typeof ch !== "object" || !String(ch.id || "").trim() ||
          !String(ch.name || "").trim() || !String(ch.url || "").trim()) return false;
      try {
        const u = new URL(ch.url);
        if (u.protocol !== "https:" && u.protocol !== "http:") return false;
      } catch { return false; }
    }
  }
  return total <= 2000;
}

async function adminApi(request, env, url) {
  if (!adminAuthorized(request, env)) {
    return json({ error: "غير مصرح. تحقق من مفتاح الإدارة." }, 401);
  }

  if (url.pathname.startsWith("/api/admin/matches")) {
    const matchesResponse = await matchesAdminApi(request, env, url);
    if (matchesResponse) return matchesResponse;
  }

  // Protected in-admin HLS preview. Accept a saved channel ID/group only;
  // never accept an arbitrary upstream URL from the browser.
  if (url.pathname === "/api/admin/preview" && (request.method === "POST" || request.method === "GET")) {
    let body = {};
    if (request.method === "GET") {
      body = { id: url.searchParams.get("id") || "", group: url.searchParams.get("group") || "" };
    } else {
      try { body = await request.json(); } catch { return json({ error: "بيانات غير صالحة" }, 400); }
    }
    const id = String(body.id || "").trim();
    const group = String(body.group || "").trim();
    if (!id || !group || id.length > 160 || group.length > 160) {
      return json({ error: "اختر قناة محفوظة للمعاينة." }, 400);
    }
    try {
      const data = await loadChannels(env);
      const list = Array.isArray(data[group]) ? data[group] : [];
      const channel = list.find(item => String(item.id) === id);
      if (!channel || !channel.url) return json({ error: "القناة غير موجودة في ملف القنوات الحالي." }, 404);
      if (channel.enabled === false) return json({ error: "هذه القناة متوقفة. فعّلها أولًا لمعاينة البث." }, 409);
      let target;
      try {
        target = new URL(String(channel.url));
        if (target.protocol !== "https:" && target.protocol !== "http:") throw new Error("protocol");
      } catch { return json({ error: "رابط المصدر المحفوظ غير صالح." }, 400); }
      const uaSettings = await getServerUASettings();
      const upstream = await fetchUpstream(target.href, request, channel.headers || {}, uaSettings.proxyUA);
      if (!upstream.ok) {
        try { await upstream.body?.cancel(); } catch {}
        return json({ error: "المصدر رفض المعاينة (HTTP " + upstream.status + "). راجع صلاحية الرابط ورؤوس المصدر." }, 502);
      }
      const contentType = upstream.headers.get("content-type") || "";
      const finalUrl = upstream.url || target.href;
      const bodyText = await upstream.text();
      if (!bodyText.replace(/^\uFEFF/, "").trimStart().startsWith("#EXTM3U")) {
        return json({ error: "المصدر لم يُرجع قائمة HLS بصيغة M3U8؛ هذه المعاينة تدعم HLS فقط.", contentType }, 415);
      }
      const manifest = await rewriteHLSManifest(env, bodyText, finalUrl, url.origin, channel.headers || {}, "/api/admin/preview-hls");
      recordAdminEvent({ type: "admin_preview", status: 200, ok: true, host: target.hostname, message: "بدء معاينة قناة محفوظة" });
      return new Response(manifest, { status: 200, headers: {
        "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
        "Cache-Control": "no-store, no-cache, must-revalidate",
        "X-Content-Type-Options": "nosniff"
      }});
    } catch (e) {
      return json({ error: "تعذر تجهيز المعاينة: " + String(e.message || e).slice(0, 180) }, 502);
    }
  }

  if (url.pathname === "/api/admin/preview-hls" && request.method === "GET") {
    const token = url.searchParams.get("token");
    if (!token) return text("Missing token", 400);
    const decoded = await verifyHLSToken(env, token);
    if (!decoded) return text("Invalid or expired preview token", 403);
    let target;
    try {
      target = new URL(decoded.url);
      if (target.protocol !== "https:" && target.protocol !== "http:") throw new Error("protocol");
    } catch { return text("Invalid upstream URL", 400); }
    try {
      const uaSettings = await getServerUASettings();
      const upstream = await fetchUpstream(target.href, request, decoded.headers, uaSettings.proxyUA);
      if (!upstream.ok) {
        try { await upstream.body?.cancel(); } catch {}
        return text("Upstream returned HTTP " + upstream.status, 502);
      }
      const contentType = upstream.headers.get("content-type") || "";
      const finalUrl = upstream.url || target.href;
      const isManifest = isProbablyM3U8(finalUrl, contentType);
      if (isManifest) {
        const bodyText = await upstream.text();
        if (bodyText.replace(/^\uFEFF/, "").trimStart().startsWith("#EXTM3U")) {
          const manifest = await rewriteHLSManifest(env, bodyText, finalUrl, url.origin, decoded.headers, "/api/admin/preview-hls");
          return new Response(manifest, { status: upstream.status, headers: {
            "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
            "Cache-Control": "no-store, no-cache, must-revalidate",
            "X-Content-Type-Options": "nosniff"
          }});
        }
        return text("Invalid HLS manifest", 502);
      }
      const headers = new Headers();
      for (const name of ["Content-Type", "Content-Length", "Content-Range", "Accept-Ranges"]) {
        const value = upstream.headers.get(name);
        if (value) headers.set(name, value);
      }
      headers.set("Cache-Control", "no-store");
      headers.set("X-Content-Type-Options", "nosniff");
      return new Response(upstream.body, { status: upstream.status, headers });
    } catch (e) {
      return text("Preview upstream error: " + String(e.message || e).slice(0, 160), 502);
    }
  }

  if (url.pathname === "/api/admin/server-ua" && request.method === "GET") {
    const settings = await getServerUASettings();
    return json({ status: "ok", settings });
  }

  if (url.pathname === "/api/admin/server-ua" && request.method === "POST") {
    let body;
    try { body = await request.json(); } catch { return json({ error: "بيانات غير صالحة" }, 400); }
    const newUA = typeof body.newUA === "string" ? body.newUA.trim() : "";
    const oldUA = typeof body.oldUA === "string" ? body.oldUA.trim() : "";
    const proxyUA = typeof body.proxyUA === "string" ? body.proxyUA.trim() : "";
    if (!newUA || !oldUA || !proxyUA || newUA.length > 200 || oldUA.length > 200 || proxyUA.length > 512 || /[\\r\\n]/.test(newUA + oldUA + proxyUA)) {
      return json({ error: "أدخل قيمتي User-Agent صحيحتين، بحد أقصى 200 حرف لكل قيمة." }, 400);
    }
    try {
      const result = await saveServerUASettings(env, newUA, oldUA, proxyUA);
      return json({ status: "ok", message: "تم حفظ إعدادات User-Agent للسيرفر. قد يستغرق انتشارها حتى 30 ثانية.", settings: result.settings });
    } catch (e) {
      return json({ error: "تعذر حفظ إعدادات السيرفر", detail: e.message }, 502);
    }
  }

  if (url.pathname === "/api/admin/failovers" && request.method === "GET") {
    return json({
      status: "ok",
      scope: "ذاكرة Worker الحالية فقط؛ تُمسح عند تبديل النسخة أو إعادة تشغيلها، والأرقام تخص هذه النسخة من السيرفر",
      summary: [...FAILOVER_STATS.values()].sort((a, b) => b.count - a.count).slice(0, 200),
      recent: ADMIN_EVENT_LOGS.filter(x => x.type === "failover").slice(0, 60),
      timestamp: new Date().toISOString()
    });
  }

  if (url.pathname === "/api/admin/logs" && request.method === "GET") {
    return json({ status: "ok", scope: "ذاكرة Worker الحالية فقط؛ السجلات تُمسح عند تبديل النسخة أو إعادة تشغيلها", logs: ADMIN_EVENT_LOGS.slice(0, 100), timestamp: new Date().toISOString() });
  }


  // GitHub-backed channel history; admin authorization is enforced above.
  if (url.pathname === "/api/admin/history" && request.method === "GET") {
    if (!env.GITHUB_TOKEN) return json({ error: "يجب ضبط GITHUB_TOKEN لعرض سجل التعديلات." }, 503);
    const apiBase = "https://api.github.com/repos/SUPERTV18/super-tv-worker";
    const headers = {
      "Authorization": "Bearer " + env.GITHUB_TOKEN,
      "Accept": "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "SUPER-TV-Admin"
    };
    const requestedSha = url.searchParams.get("sha");
    try {
      if (requestedSha) {
        if (!/^[0-9a-f]{7,40}$/i.test(requestedSha)) return json({ error: "معرّف النسخة غير صالح." }, 400);
        const response = await fetch(apiBase + "/contents/public/data/channels.json?ref=" + encodeURIComponent(requestedSha), { headers });
        const payload = await response.json();
        if (!response.ok) return json({ error: response.status === 404 ? "ملف القنوات غير موجود في هذه النسخة." : "تعذر قراءة النسخة من GitHub.", detail: payload.message }, response.status === 404 ? 404 : 502);
        const binary = atob(String(payload.content || "").replace(/\s/g, ""));
        const bytes = Uint8Array.from(binary, ch => ch.charCodeAt(0));
        const channels = JSON.parse(new TextDecoder().decode(bytes));
        if (!validateChannelsData(channels)) return json({ error: "النسخة التاريخية تحتوي بيانات قنوات غير صالحة." }, 422);
        return json({ sha: requestedSha, channels });
      }
      const response = await fetch(apiBase + "/commits?path=public/data/channels.json&per_page=30", { headers });
      const payload = await response.json();
      if (!response.ok) return json({ error: "تعذر تحميل سجل GitHub.", detail: payload.message }, 502);
      const commits = payload.map(item => ({
        sha: item.sha,
        message: item.commit?.message || "",
        date: item.commit?.committer?.date || item.commit?.author?.date || "",
        author: item.author?.login || item.commit?.author?.name || "غير معروف"
      }));
      return json({ status: "ok", commits });
    } catch (e) {
      return json({ error: "فشل الاتصال بسجل GitHub.", detail: String(e.message || e) }, 502);
    }
  }

  if (url.pathname === "/api/admin/restore" && request.method === "POST") {
    if (!env.GITHUB_TOKEN) return json({ error: "يجب ضبط GITHUB_TOKEN لاسترجاع النسخ." }, 503);
    let body;
    try { body = await request.json(); } catch { return json({ error: "بيانات الطلب غير صالحة." }, 400); }
    const sha = String(body.sha || "");
    if (!/^[0-9a-f]{7,40}$/i.test(sha)) return json({ error: "معرّف النسخة غير صالح." }, 400);
    const apiUrl = "https://api.github.com/repos/SUPERTV18/super-tv-worker/contents/public/data/channels.json";
    const headers = {
      "Authorization": "Bearer " + env.GITHUB_TOKEN,
      "Accept": "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "SUPER-TV-Admin"
    };
    try {
      const historicalResponse = await fetch(apiUrl + "?ref=" + encodeURIComponent(sha), { headers });
      const historical = await historicalResponse.json();
      if (!historicalResponse.ok) return json({ error: "تعذر قراءة النسخة المختارة.", detail: historical.message }, historicalResponse.status === 404 ? 404 : 502);
      const binary = atob(String(historical.content || "").replace(/\s/g, ""));
      const bytes = Uint8Array.from(binary, ch => ch.charCodeAt(0));
      let data;
      try { data = JSON.parse(new TextDecoder().decode(bytes)); } catch { return json({ error: "النسخة المختارة ليست JSON صالحًا." }, 422); }
      if (!validateChannelsData(data)) return json({ error: "النسخة المختارة تحتوي بيانات قنوات غير صالحة." }, 422);

      const currentResponse = await fetch(apiUrl, { headers });
      const current = await currentResponse.json();
      if (!currentResponse.ok) return json({ error: "تعذر قراءة النسخة الحالية.", detail: current.message }, 502);
      const encoded = btoa(Array.from(new TextEncoder().encode(JSON.stringify(data, null, 2)), b => String.fromCharCode(b)).join(""));
      const saveResponse = await fetch(apiUrl, {
        method: "PUT",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          message: "Restore channels from commit " + sha.slice(0, 7) + " via SUPER LIVE TV Admin",
          content: encoded,
          sha: current.sha,
          branch: "main"
        })
      });
      const saved = await saveResponse.json();
      if (!saveResponse.ok) return json({ error: "فشل حفظ النسخة المسترجعة.", detail: saved.message }, saveResponse.status === 409 ? 409 : 502);
      CHANNELS_MEMORY_CACHE = data;
      CHANNELS_MEMORY_CACHE_TIME = Date.now();
      try { await caches.default.delete(new Request(CHANNELS_GITHUB_URL, { method: "GET" })); } catch {}
      return json({ status: "ok", sha: saved.commit?.sha || null, message: "تم استرجاع القنوات وحفظها كتعديل جديد في GitHub." });
    } catch (e) {
      return json({ error: "فشل استرجاع النسخة.", detail: String(e.message || e) }, 502);
    }
  }

  if (url.pathname === "/api/admin/block" && (request.method === "POST" || request.method === "DELETE")) {
    let body = {}; try { body = await request.json(); } catch { return json({ error: "بيانات غير صالحة" }, 400); }
    const sessionId = String(body.sessionId || "");
    if (!/^[a-f0-9]{64}$/i.test(sessionId)) return json({ error: "معرّف الجهاز غير صالح" }, 400);
    if (!env.TRACKER) return json({ error: "Durable Object TRACKER غير مربوط" }, 503);
    try {
      const stub = env.TRACKER.get(env.TRACKER.idFromName("global-viewers"));
      const response = await stub.fetch("https://viewer-tracker/" + (request.method === "POST" ? "block" : "unblock"), {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId, note: String(body.note || "").slice(0, 200), now: Date.now() })
      });
      return new Response(await response.text(), { status: response.status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
    } catch (e) { return json({ error: "تعذر تحديث الحظر", detail: String(e.message || e) }, 502); }
  }

  if (url.pathname === "/api/admin/blocked" && request.method === "GET") {
    if (!env.TRACKER) return json({ error: "Durable Object TRACKER غير مربوط", blocked: [] }, 503);
    try {
      const stub = env.TRACKER.get(env.TRACKER.idFromName("global-viewers"));
      const response = await stub.fetch("https://viewer-tracker/blocked");
      return new Response(await response.text(), { status: response.status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
    } catch (e) { return json({ error: "تعذر قراءة قائمة الحظر", detail: String(e.message || e), blocked: [] }, 502); }
  }

  if (url.pathname === "/api/admin/viewer-history" && request.method === "GET") {
    if (!env.TRACKER) return json({ error: "Durable Object TRACKER غير مربوط", viewers: [] }, 503);
    try {
      const stub = env.TRACKER.get(env.TRACKER.idFromName("global-viewers"));
      const response = await stub.fetch("https://viewer-tracker/history?limit=" + encodeURIComponent(url.searchParams.get("limit") || "500"));
      const data = await response.json();
      if (response.ok && Array.isArray(data.viewers)) {
        const blockedIds = new Set((data.blocked || []).map(v => String(v.sessionId)));
        data.viewers = data.viewers.map(v => ({ ...v, blocked: blockedIds.has(String(v.sessionId)),
          device: v.device || classifyViewerDevice(v.ua), app: v.app || classifyViewerApp(v.ua) }));
        data.blockedCount = Number(data.blockedCount) || blockedIds.size;
      }
      return json(data, response.status);
    } catch (e) { return json({ error: "تعذر قراءة سجل المشاهدين", detail: String(e.message || e), viewers: [] }, 502); }
  }

  if (url.pathname === "/api/admin/viewers" && request.method === "GET") {
    if (!env.TRACKER) return json({ error: "Durable Object TRACKER غير مربوط بإعدادات Worker.", status: "unavailable", viewers: [] }, 503);
    try {
      const stub = env.TRACKER.get(env.TRACKER.idFromName("global-viewers"));
      const response = await stub.fetch("https://viewer-tracker/list", { method: "GET" });
      const data = await response.json();
      if (response.ok && Array.isArray(data.viewers)) {
        const blockedIds = new Set((data.blocked || []).map(v => String(v.sessionId)));
        data.viewers = data.viewers.map(v => ({ ...v, blocked: blockedIds.has(String(v.sessionId)) }));
        try {
          const channels = await loadChannels(env);
          const index = new Map();
          for (const [group, items] of Object.entries(channels)) {
            if (!Array.isArray(items)) continue;
            for (const ch of items) index.set(String(ch.id), { name: String(ch.name || ch.id), group });
          }
          data.viewers = data.viewers.map(v => ({
            ...v,
            device: v.device || classifyViewerDevice(v.ua),
            app: v.app || classifyViewerApp(v.ua),
            name: index.get(String(v.ch))?.name || String(v.ch),
            group: index.get(String(v.ch))?.group || ""
          }));
        } catch {}
      }
      return json({ ...data, status: response.ok ? "ok" : "unavailable" }, response.status);
    } catch (e) {
      return json({ error: "تعذر قراءة جلسات المشاهدة", detail: String(e.message || e), viewers: [] }, 502);
    }
  }

  if (url.pathname === "/api/admin/check-channels" && request.method === "POST") {
    let body = {};
    try { body = await request.json(); } catch {}
    let data;
    try { data = await loadChannels(env); } catch (e) { return json({ error: "تعذر تحميل القنوات", detail: e.message }, 500); }
    const wanted = Array.isArray(body.ids) ? new Set(body.ids.map(String)) : null;
    const candidates = [];
    for (const [group, items] of Object.entries(data)) {
      if (!Array.isArray(items)) continue;
      for (const ch of items) {
        if (ch && ch.url && (!wanted || wanted.has(String(ch.id)))) candidates.push({ id: String(ch.id), name: String(ch.name || ch.id), group, url: String(ch.url), headers: ch.headers || {} });
      }
    }
    const batch = candidates.slice(0, 25);
    const results = [];
    for (const ch of batch) {
      const started = Date.now();
      try {
        const target = new URL(ch.url);
        if (target.protocol !== "http:" && target.protocol !== "https:") throw new Error("Unsupported protocol");
        const uaSettings = await getServerUASettings();
        const headers = getUpstreamHeaders(target.href, ch.headers, uaSettings.proxyUA);
        const response = await fetch(target.href, { method: "GET", redirect: "follow", headers, signal: AbortSignal.timeout(8000) });
        const contentType = response.headers.get("content-type") || "";
        let playlistText = "";
        let playlistDetected = false;
        let firstMediaUri = "";
        let playlistKind = "";
        // Read only a small prefix, then cancel; never download a full playlist.
        if (response.ok && response.body) {
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let bytes = 0;
          try {
            while (bytes < 16384) {
              const part = await reader.read();
              if (part.done) break;
              bytes += part.value.byteLength;
              playlistText += decoder.decode(part.value, { stream: true });
              if (playlistText.includes("#EXTM3U") && playlistText.includes("\\n")) break;
              if (bytes >= 16384) break;
            }
          } finally {
            try { await reader.cancel(); } catch {}
          }
          playlistDetected = playlistText.trimStart().startsWith("#EXTM3U");
          if (playlistDetected) {
            const lines = playlistText.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
            playlistKind = lines.some(line => line.startsWith("#EXT-X-STREAM-INF")) ? "master"
              : lines.some(line => line.startsWith("#EXTINF")) ? "media" : "playlist";
            const afterExtinf = lines.findIndex(line => line.startsWith("#EXTINF"));
            const nextUri = afterExtinf >= 0 ? lines.slice(afterExtinf + 1).find(line => !line.startsWith("#")) : "";
            const variantIndex = lines.findIndex(line => line.startsWith("#EXT-X-STREAM-INF"));
            const nextVariant = variantIndex >= 0 ? lines.slice(variantIndex + 1).find(line => !line.startsWith("#")) : "";
            firstMediaUri = nextUri || nextVariant || "";
          }
        } else {
          try { await response.body?.cancel(); } catch {}
        }
        let segmentStatus = null;
        let segmentElapsedMs = null;
        let segmentError = "";
        if (response.ok && playlistDetected && firstMediaUri) {
          try {
            const mediaUrl = new URL(firstMediaUri, response.url || target.href);
            if (mediaUrl.protocol !== "http:" && mediaUrl.protocol !== "https:") throw new Error("Unsupported media URL protocol");
            const mediaStarted = Date.now();
            const mediaResponse = await fetch(mediaUrl.href, {
              method: "GET",
              redirect: "follow",
              headers: { ...headers, Range: "bytes=0-0" },
              signal: AbortSignal.timeout(5000)
            });
            segmentStatus = mediaResponse.status;
            segmentElapsedMs = Date.now() - mediaStarted;
            try { await mediaResponse.body?.cancel(); } catch {}
            if (!mediaResponse.ok && mediaResponse.status !== 206) segmentError = "أول ملف تابع للقائمة لم يستجب بنجاح";
          } catch (mediaError) {
            segmentError = String(mediaError.message || mediaError);
          }
        }
        const category = response.status === 403 ? "source_forbidden"
          : response.status === 401 ? "source_unauthorized"
          : response.status === 404 ? "source_not_found"
          : response.status >= 500 ? "upstream_server_error"
          : response.status >= 400 ? "http_error"
          : !response.ok ? "http_redirect_or_other"
          : playlistDetected && segmentStatus !== null && !(segmentStatus >= 200 && segmentStatus < 300) ? "hls_media_error"
          : response.ok ? "http_ok" : "http_redirect_or_other";
        const categoryLabel = response.status === 403 ? "رفض المصدر (403)"
          : response.status === 401 ? "يتطلب صلاحية (401)"
          : response.status === 404 ? "المصدر غير موجود (404)"
          : response.status >= 500 ? "خطأ في خادم المصدر"
          : response.status >= 400 ? "خطأ HTTP"
          : !response.ok ? "استجابة غير متوقعة"
          : playlistDetected && segmentStatus !== null && !(segmentStatus >= 200 && segmentStatus < 300) ? "قائمة HLS موجودة لكن أول ملف تابع فشل"
          : playlistDetected && segmentStatus !== null ? "قائمة HLS وأول ملف تابع استجابا"
          : playlistDetected ? "قائمة HLS موجودة؛ لم يُحدد ملف تابع للفحص"
          : "استجابة HTTP ناجحة — نوع البث غير مؤكد";
        const result = {
          id: ch.id, name: ch.name, group: ch.group, status: response.status,
          ok: response.ok && !(playlistDetected && segmentStatus !== null && !(segmentStatus >= 200 && segmentStatus < 300)),
          category, categoryLabel, playlistDetected, playlistKind,
          segmentStatus, segmentElapsedMs, segmentError,
          contentType, elapsedMs: Date.now() - started,
          finalHost: (() => { try { return new URL(response.url || target.href).hostname; } catch { return ""; } })(),
          checkedAt: new Date().toISOString()
        };
        results.push(result);
        recordAdminEvent({ type: "channel_check", channelId: ch.id, channel: ch.name, status: result.status, ok: result.ok, elapsedMs: result.elapsedMs, message: result.ok ? "فحص المصدر نجح" : "استجابة HTTP غير ناجحة" });
      } catch (e) {
        const errorMessage = String(e.message || e);
        const timedOut = /timeout|timed out|abort/i.test(errorMessage) || e?.name === "TimeoutError";
        const result = { id: ch.id, name: ch.name, group: ch.group, status: 0, ok: false, category: timedOut ? "timeout" : "connection_error", categoryLabel: timedOut ? "انتهت مهلة الفحص" : "فشل اتصال بالمصدر", contentType: "", elapsedMs: Date.now() - started, error: timedOut ? "لم يستجب المصدر خلال المهلة المحددة" : errorMessage, checkedAt: new Date().toISOString() };
        results.push(result);
        recordAdminEvent({ type: "channel_check", channelId: ch.id, channel: ch.name, status: 0, ok: false, elapsedMs: result.elapsedMs, message: result.error });
      }
    }
    return json({ status: "ok", checked: results.length, totalAvailable: candidates.length, limited: candidates.length > batch.length, results, timestamp: new Date().toISOString() });
  }

  if (url.pathname === "/api/admin/stats" && request.method === "GET") {
    let channelCount = 0;
    let groupCount = 0;
    let viewerTotal = 0;
    const viewers = [];
    try {
      const data = await loadChannels(env);
      groupCount = Object.keys(data).length;
      for (const [group, items] of Object.entries(data)) {
        if (!Array.isArray(items)) continue;
        channelCount += items.length;
        for (const ch of items) {
          const v = VIEWERS_MEMORY.get(String(ch.id));
          const count = v && v.resetAt > Date.now() ? v.count : 0;
          viewerTotal += count;
          viewers.push({ id: String(ch.id), name: ch.name || String(ch.id), group, viewers: count });
        }
      }
      return json({
        status: "ok",
        channelCount,
        groupCount,
        activeViewerRequests: viewerTotal,
        viewerStatsScope: "عداد طلبات مؤقت داخل ذاكرة Worker؛ الجلسات الفعلية تُعرض من Durable Object",
        viewers,
        timestamp: new Date().toISOString()
      });
    } catch (e) {
      return json({ error: "تعذر تحميل القنوات", detail: e.message }, 500);
    }
  }

  if (url.pathname === "/api/admin/test" && request.method === "POST") {
    let body;
    try { body = await request.json(); } catch { return json({ error: "بيانات غير صالحة" }, 400); }
    let target;
    try {
      target = new URL(String(body.url || ""));
      if (target.protocol !== "https:" && target.protocol !== "http:") throw new Error("protocol");
    } catch { return json({ error: "رابط غير صالح" }, 400); }
    try {
      const uaSettings = await getServerUASettings();
      const headers = getUpstreamHeaders(target.href, body.headers || {}, uaSettings.proxyUA);
      const response = await fetch(target.href, { method: "GET", redirect: "follow", headers, signal: AbortSignal.timeout(8000) });
      const result = {
        status: response.status,
        ok: response.ok,
        contentType: response.headers.get("content-type") || "",
        contentLength: response.headers.get("content-length") || null,
        redirected: response.redirected,
        finalHost: (() => { try { return new URL(response.url || target.href).hostname; } catch { return ""; } })()
      };
      try { await response.body?.cancel(); } catch {}
      recordAdminEvent({ type: "source_test", status: result.status, ok: result.ok, host: result.finalHost, elapsedMs: null, message: result.ok ? "اختبار المصدر نجح" : "المصدر أعاد HTTP " + result.status });
      return json(result);
    } catch (e) {
      return json({ error: "فشل الاتصال بالمصدر", detail: e.message }, 502);
    }
  }

  if (url.pathname === "/api/admin/channels" && request.method === "GET") {
    try { return json(await loadChannels(env)); }
    catch (e) { return json({ error: e.message }, 500); }
  }

  if (url.pathname === "/api/admin/channels" && request.method === "POST") {
    if (!env.GITHUB_TOKEN) {
      return json({ error: "يجب ضبط GitHub Secret باسم GITHUB_TOKEN في إعدادات Worker." }, 503);
    }
    let data;
    try { data = await request.json(); } catch { return json({ error: "JSON غير صالح" }, 400); }
    if (!validateChannelsData(data)) {
      return json({ error: "بيانات القنوات غير صالحة. تأكد من المجموعة والمعرّف والاسم والرابط." }, 400);
    }
    const apiUrl = "https://api.github.com/repos/SUPERTV18/super-tv-worker/contents/public/data/channels.json";
    const apiHeaders = {
      "Authorization": "Bearer " + env.GITHUB_TOKEN,
      "Accept": "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "SUPER-TV-Admin"
    };
    try {
      const currentResponse = await fetch(apiUrl, { headers: apiHeaders });
      if (!currentResponse.ok) throw new Error("GitHub read failed: " + currentResponse.status);
      const current = await currentResponse.json();
      const encoded = btoa(Array.from(new TextEncoder().encode(JSON.stringify(data, null, 2)), b => String.fromCharCode(b)).join(""));
      const saveResponse = await fetch(apiUrl, {
        method: "PUT",
        headers: { ...apiHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          message: "Update channels from SUPER LIVE TV Admin",
          content: encoded,
          sha: current.sha,
          branch: "main"
        })
      });
      const saveResult = await saveResponse.json();
      if (!saveResponse.ok) throw new Error(saveResult.message || ("GitHub write failed: " + saveResponse.status));

      CHANNELS_MEMORY_CACHE = data;
      CHANNELS_MEMORY_CACHE_TIME = Date.now();
      try {
        const cachedRequest = new Request(CHANNELS_GITHUB_URL, { method: "GET" });
        await caches.default.delete(cachedRequest);
      } catch {}
      return json({ status: "ok", message: "تم حفظ القنوات في GitHub بنجاح", commit: saveResult.commit?.sha || null });
    } catch (e) {
      console.error("ADMIN CHANNEL SAVE ERROR", e.message);
      return json({ error: "فشل الحفظ إلى GitHub", detail: e.message }, 502);
    }
  }

  return json({ error: "Method not allowed" }, 405);
}

// ============================================================
// MATCHES ADMIN  (جدول المباريات)
// يعدّل ملف matchesdawry.json في مستودع match-api- على GitHub.
// الـ API العام https://matches-api.super-stv.workers.dev/api/matches يقرأ منه.
// Secret مطلوب:  MATCHES_GITHUB_TOKEN  (Contents: Read and write على SUPERTV18/match-api-)
// لو لم يوجد يُستخدم GITHUB_TOKEN (يلزم أن يملك صلاحية على المستودع نفسه).
// ============================================================

const MATCHES_GH = { owner: "SUPERTV18", repo: "match-api-", path: "matchesdawry.json", branch: "main" };
const MATCHES_MAX = 1500;
// ملفات الجداول المتاحة: league = الدوريات (الافتراضي) ، national = المنتخبات
const MATCHES_FILES = { league: "matchesdawry.json", national: "matches.json" };
function matchesFileOf(url) {
  const k = url.searchParams.get("file") || "league";
  return MATCHES_FILES[k] || MATCHES_FILES.league;
}

function matchesToken(env) { return env.MATCHES_GITHUB_TOKEN || env.GITHUB_TOKEN || ""; }

async function matchesGh(env, path, init) {
  const token = matchesToken(env);
  if (!token) throw Object.assign(new Error("يجب ضبط Secret باسم MATCHES_GITHUB_TOKEN في إعدادات Worker."), { status: 503 });
  const res = await fetch("https://api.github.com/repos/" + MATCHES_GH.owner + "/" + MATCHES_GH.repo + path, {
    ...(init || {}),
    headers: {
      "Authorization": "Bearer " + token,
      "Accept": "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "SUPER-TV-Admin",
      ...((init && init.headers) || {})
    }
  });
  return res;
}

function matchesB64Decode(b64) {
  const bin = atob(String(b64).replace(/\s/g, ""));
  return new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0)));
}
function matchesB64Encode(text) {
  return btoa(Array.from(new TextEncoder().encode(text), b => String.fromCharCode(b)).join(""));
}

async function matchesReadFile(env, ref, path, optional) {
  const q = "?ref=" + encodeURIComponent(ref || MATCHES_GH.branch);
  const res = await matchesGh(env, "/contents/" + (path || MATCHES_GH.path) + q);
  if (res.status === 404) { if (optional) return null; throw Object.assign(new Error("ملف المباريات غير موجود في المستودع."), { status: 404 }); }
  if (!res.ok) throw Object.assign(new Error("تعذر قراءة ملف المباريات من GitHub: " + res.status), { status: 502 });
  const meta = await res.json();
  let text;
  if (meta.content && meta.encoding === "base64") text = matchesB64Decode(meta.content);
  else {
    // الملفات الأكبر من 1MB لا تأتي بمحتوى: نقرأ blob
    const b = await matchesGh(env, "/git/blobs/" + meta.sha);
    if (!b.ok) throw Object.assign(new Error("تعذر قراءة المحتوى: " + b.status), { status: 502 });
    text = matchesB64Decode((await b.json()).content);
  }
  let data;
  try { data = JSON.parse(text.replace(/^﻿/, "")); } catch { throw Object.assign(new Error("ملف المباريات الحالي ليس JSON صالحًا."), { status: 502 }); }
  return { data, sha: meta.sha };
}

function validateMatches(data) {
  if (!Array.isArray(data)) return "الملف يجب أن يكون مصفوفة مباريات";
  if (data.length > MATCHES_MAX) return "عدد المباريات أكبر من الحد المسموح (" + MATCHES_MAX + ")";
  for (let i = 0; i < data.length; i++) {
    const m = data[i], n = "المباراة رقم " + (i + 1);
    if (!m || typeof m !== "object" || Array.isArray(m)) return n + " غير صالحة";
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(String(m.time || ""))) return n + ": صيغة الوقت يجب أن تكون YYYY-MM-DDTHH:mm:ss";
    if (!String(m.league || "").trim()) return n + ": البطولة مطلوبة";
    for (const k of ["team1", "team2"]) {
      const t = m[k];
      if (t == null) continue;
      if (typeof t !== "object" || Array.isArray(t)) return n + ": " + k + " غير صالح";
    }
    if (!String(m.title || "").trim() && !(m.team1 && m.team1.name) && !(m.team2 && m.team2.name)) return n + ": يلزم عنوان أو اسم فريق";
    if (m.channels != null) {
      if (!Array.isArray(m.channels)) return n + ": القنوات يجب أن تكون قائمة";
      for (const c of m.channels) {
        if (!c || typeof c !== "object" || !String(c.name || "").trim() || !String(c.url || "").trim()) return n + ": قناة بدون اسم أو رابط";
        if (!/^(go:[\w.\-]+|https?:\/\/\S+)$/i.test(String(c.url).trim())) return n + ": رابط قناة غير مدعوم (" + c.url + ")";
      }
    }
  }
  return "";
}

async function matchesSave(env, data, sha, message, path) {
  const body = {
    message: message || "Update matches from SUPER LIVE TV Admin",
    content: matchesB64Encode(JSON.stringify(data, null, 2) + "\n"),
    branch: MATCHES_GH.branch
  };
  if (sha) body.sha = sha;
  const res = await matchesGh(env, "/contents/" + (path || MATCHES_GH.path), {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
  });
  const out = await res.json().catch(() => ({}));
  if (res.status === 409 || res.status === 422) throw Object.assign(new Error("الملف تغيّر على GitHub أثناء الحفظ. أعد التحميل وحاول مرة أخرى."), { status: 409 });
  if (!res.ok) throw Object.assign(new Error(out.message || ("فشل الكتابة إلى GitHub: " + res.status)), { status: 502 });
  return { sha: out.content && out.content.sha, commit: out.commit && out.commit.sha };
}


// ------------------------------------------------------------
// CONFIG (قوالب القنوات + النشر التلقائي + التنبيهات) -> matches-config.json
// ------------------------------------------------------------
const MATCHES_CONFIG_PATH = "matches-config.json";
function matchesDefaultConfig() {
  return { templates: [], teams: [], leagueMap: {}, broadcasts: { byLeague: {}, byMatch: {} }, autoImport: { enabled: false, daysAhead: 1, leagues: [], hidden: true, templateId: "" }, autoPublish: { enabled: false, hoursBefore: 2 }, alerts: { enabled: false, minutesBefore: 60, noChannels: true } };
}
function matchesNormBroadcasts(b) {
  const o = { byLeague: {}, byMatch: {} };
  if (!b || typeof b !== "object") return o;
  for (const k of ["byLeague", "byMatch"]) { const v = b[k]; if (v && typeof v === "object" && !Array.isArray(v)) for (const [a, n] of Object.entries(v)) if (typeof n === "string" && n.trim()) o[k][a] = n; }
  return o;
}
function matchesNormalizeConfig(c) {
  const d = matchesDefaultConfig();
  c = c && typeof c === "object" && !Array.isArray(c) ? c : {};
  return {
    templates: Array.isArray(c.templates) ? c.templates : [],
    teams: Array.isArray(c.teams) ? c.teams : [],
    leagueMap: c.leagueMap && typeof c.leagueMap === "object" && !Array.isArray(c.leagueMap) ? c.leagueMap : {},
    broadcasts: matchesNormBroadcasts(c.broadcasts),
    autoImport: { ...d.autoImport, ...(c.autoImport || {}) },
    autoPublish: { ...d.autoPublish, ...(c.autoPublish || {}) },
    alerts: { ...d.alerts, ...(c.alerts || {}) }
  };
}
function validateMatchesConfig(c) {
  if (!c || typeof c !== "object" || Array.isArray(c)) return "الإعدادات غير صالحة";
  if (!Array.isArray(c.templates) || c.templates.length > 200) return "قائمة القوالب غير صالحة";
  const ids = new Set();
  for (const t of c.templates) {
    if (!t || typeof t !== "object") return "قالب غير صالح";
    const id = String(t.id || "").trim();
    if (!id || ids.has(id)) return "معرّف قالب مفقود أو مكرر";
    ids.add(id);
    if (!String(t.name || "").trim() || String(t.name).length > 80) return "اسم القالب مطلوب (حتى 80 حرفًا)";
    if (String(t.desc || "").length > 200) return "وصف القالب طويل";
    if (!Array.isArray(t.channels) || t.channels.length > 60) return "قنوات القالب غير صالحة";
    for (const ch of t.channels) {
      if (!ch || !String(ch.name || "").trim() || !/^(go:[\w.\-]+|https?:\/\/\S+)$/i.test(String(ch.url || "").trim())) return "قناة غير صالحة داخل القالب «" + t.name + "»";
    }
  }
  if (c.teams !== undefined) {
    if (!Array.isArray(c.teams) || c.teams.length > 3000) return "مكتبة الفرق غير صالحة";
    const names = new Set();
    for (const t of c.teams) {
      const n = t && String(t.name || "").trim();
      const f = String(t && t.flag || "").trim();
      // يُسمح بنفس الاسم لفريقين مختلفين (مثل الأهلي المصري/السعودي) إذا اختلف الشعار
      if (!n || n.length > 80 || names.has(n + "|" + f)) return "اسم فريق مفقود أو مكرر في المكتبة";
      names.add(n + "|" + f);
      if (String(t.en || "").length > 80) return "اسم إنجليزي طويل";
      if (f && !/^https?:\/\/\S+$/i.test(f)) return "رابط شعار غير صالح للفريق «" + n + "»";
      if (t.src !== undefined && (!Array.isArray(t.src) || t.src.length > 12 || t.src.some(x => typeof x !== "string" || x.length > 400))) return "مصادر الشعار غير صالحة للفريق «" + n + "»";
      if (t.lg !== undefined && (!Array.isArray(t.lg) || t.lg.length > 30 || t.lg.some(x => typeof x !== "string" || x.length > 120))) return "بطولات غير صالحة للفريق «" + n + "»";
      if (t.alias !== undefined && (!Array.isArray(t.alias) || t.alias.length > 12 || t.alias.some(a => !a || typeof a.n !== "string" || a.n.length > 80 || typeof a.f !== "string" || a.f.length > 400))) return "أسماء بديلة غير صالحة للفريق «" + n + "»";
    }
  }
  if (c.leagueMap !== undefined) {
    if (!c.leagueMap || typeof c.leagueMap !== "object" || Array.isArray(c.leagueMap)) return "خريطة أسماء البطولات غير صالحة";
    const ks = Object.keys(c.leagueMap);
    if (ks.length > 400) return "خريطة أسماء البطولات كبيرة";
    for (const k of ks) { const v = c.leagueMap[k]; if (!k || k.length > 120 || typeof v !== "string" || !v.trim() || v.length > 80) return "اسم بطولة غير صالح في الخريطة"; }
  }
  if (c.broadcasts !== undefined) {
    const b = c.broadcasts;
    if (!b || typeof b !== "object" || Array.isArray(b)) return "إعدادات القنوات الناقلة غير صالحة";
    for (const k of ["byLeague", "byMatch"]) {
      const v = b[k] === undefined ? {} : b[k];
      if (!v || typeof v !== "object" || Array.isArray(v) || Object.keys(v).length > 3000) return "إعدادات القنوات الناقلة غير صالحة";
      for (const [a, n] of Object.entries(v)) if (!a || a.length > 200 || typeof n !== "string" || !n.trim() || n.length > 160) return "قناة ناقلة غير صالحة";
    }
  }
  if (c.autoImport !== undefined) {
    const ai = c.autoImport;
    if (!ai || typeof ai !== "object" || typeof ai.enabled !== "boolean" || !Number.isInteger(Number(ai.daysAhead)) || ai.daysAhead < 0 || ai.daysAhead > 3) return "إعدادات الجلب التلقائي غير صالحة";
    if (!Array.isArray(ai.leagues) || ai.leagues.length > 100 || ai.leagues.some(x => typeof x !== "string" || !x || x.length > 120)) return "قائمة بطولات الجلب غير صالحة";
    if (typeof ai.hidden !== "boolean" || typeof (ai.templateId || "") !== "string") return "إعدادات الجلب التلقائي غير صالحة";
  }
  const a = c.autoPublish || {}, al = c.alerts || {};
  if (typeof a.enabled !== "boolean" || !(Number(a.hoursBefore) >= 0.25 && Number(a.hoursBefore) <= 24)) return "إعدادات النشر التلقائي غير صالحة";
  if (typeof al.enabled !== "boolean" || !(Number(al.minutesBefore) >= 5 && Number(al.minutesBefore) <= 720)) return "إعدادات التنبيهات غير صالحة";
  return "";
}
async function matchesLoadConfig(env) {
  const r = await matchesReadFile(env, null, MATCHES_CONFIG_PATH, true);
  if (!r) return { config: matchesDefaultConfig(), sha: null };
  return { config: matchesNormalizeConfig(r.data), sha: r.sha };
}

// ------------------------------------------------------------
// CRON: نشر تلقائي (إزالة x قبل البداية) + تنبيهات Telegram
// ------------------------------------------------------------
function matchesCairoNow() {
  try {
    return new Intl.DateTimeFormat("sv-SE", { timeZone: "Africa/Cairo", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(new Date()).replace(" ", "T");
  } catch { return new Date(Date.now() + 2 * 3600e3).toISOString().slice(0, 19); }
}
function matchesMs(s) { return Date.parse(String(s || "").slice(0, 19) + "Z"); }
function matchesIsHidden(m) { return /\sx\s*$/i.test(String(m && m.league || "")); }
function matchesTitle(m) { return ((m.team1 && m.team1.name) || "") + " × " + ((m.team2 && m.team2.name) || ""); }
function matchesEsc(s) { return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }
function matchesTelegramReady(env) { return Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID); }
async function matchesTelegram(env, html) {
  if (!matchesTelegramReady(env)) throw new Error("لم يُضبط TELEGRAM_BOT_TOKEN و TELEGRAM_CHAT_ID في الـ Worker.");
  const res = await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/sendMessage", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text: html, parse_mode: "HTML", disable_web_page_preview: true })
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok || out.ok === false) throw new Error("Telegram: " + (out.description || res.status));
  return true;
}
// منع تكرار التنبيه: KV لو متاح وإلا Cache API
async function matchesSeen(env, key) {
  try {
    if (env.DATA_KV) return Boolean(await env.DATA_KV.get("mt:" + key));
    return Boolean(await caches.default.match(new Request("https://matches-alerts.local/" + encodeURIComponent(key))));
  } catch { return false; }
}
async function matchesMarkSeen(env, key) {
  try {
    if (env.DATA_KV) await env.DATA_KV.put("mt:" + key, "1", { expirationTtl: 172800 });
    else await caches.default.put(new Request("https://matches-alerts.local/" + encodeURIComponent(key)), new Response("1", { headers: { "Cache-Control": "max-age=172800" } }));
  } catch {}
}
async function matchesStoreLastRun(env, out) {
  try {
    const body = JSON.stringify({ at: out.at, imported: out.imported.length, published: out.published.length, alerts: out.alerts.length, errors: out.errors, dry: out.dry });
    if (env.DATA_KV) await env.DATA_KV.put("mt:lastRun", body, { expirationTtl: 30 * 86400 });
    else await caches.default.put(new Request("https://matches-alerts.local/lastRun"), new Response(body, { headers: { "Cache-Control": "max-age=2592000" } }));
  } catch {}
}
async function matchesLoadLastRun(env) {
  try {
    if (env.DATA_KV) return JSON.parse(await env.DATA_KV.get("mt:lastRun") || "null");
    const r = await caches.default.match(new Request("https://matches-alerts.local/lastRun"));
    return r ? await r.json() : null;
  } catch { return null; }
}
function matchesNormName(x) { return String(x || "").split("|")[0].replace(/[ً-ٟ]/g, "").replace(/\s+/g, " ").trim().toLowerCase(); }
// ---- ربط فريق المصدر بمكتبتك: بالاسم + الشعار حتى لا يختلط فريقان بنفس الاسم ----
const MATCHES_YS_RE = /imgs\.ysscores\.com/i;
function matchesLibConflict(e, f) {
  f = String(f || "").trim();
  if (!f) return false;
  if (e.flag === f || (e.src || []).includes(f)) return false;
  if ((e.src || []).length) return true;
  return MATCHES_YS_RE.test(f) && MATCHES_YS_RE.test(e.flag || "");
}
function matchesMapTeam(t, lib, league) {
  const n = String(t.name || "").trim(), k = n.toLowerCase(), f = String(t.flag || "").trim();
  const al = lib.find(l => (l.alias || []).some(a => String(a.n).toLowerCase() === k && a.f === f));
  if (al) return { name: al.name, flag: al.flag || f };
  const ok = lib.filter(l => l.name.toLowerCase() === k || (l.en && l.en.toLowerCase() === k) || (l.alias || []).some(a => String(a.n).toLowerCase() === k)).filter(l => !matchesLibConflict(l, f));
  const lg = String(league || "").replace(/\s+x\s*$/i, "").trim();
  const e = ok.find(l => f && (l.flag === f || (l.src || []).includes(f)))
    || (lg && ok.filter(l => (l.lg || []).includes(lg)).length === 1 ? ok.find(l => (l.lg || []).includes(lg)) : null)
    || (ok.length === 1 ? ok[0] : null);
  return e ? { name: e.name, flag: e.flag || f } : { name: n, flag: f };
}
async function matchesAutoImport(env, config, dry, out) {
  const ai = config.autoImport;
  if (!ai || !ai.enabled || !(ai.leagues || []).length) return;
  const key = "imp|" + out.at.slice(0, 13);
  if (!dry && await matchesSeen(env, key)) return;
  let cur;
  try { cur = await matchesReadFile(env, null, MATCHES_FILES.league); } catch (e) { out.errors.push("الجلب التلقائي: " + e.message); return; }
  const list = Array.isArray(cur.data) ? cur.data.slice() : [];
  const lib = config.teams || [], lmap = config.leagueMap || {};
  const mine = [...new Set(list.map(m => String(m.league || "").replace(/\s+x\s*$/i, "").trim()).filter(Boolean))];
  const tpl = (config.templates || []).find(t => t.id === ai.templateId);
  const tkey = (d, a, b) => String(d).slice(0, 10) + "|" + [a, b].map(x => String(x).trim().toLowerCase()).sort().join("|");
  const exist = new Set(list.map(m => tkey(m.time, (m.team1 || {}).name, (m.team2 || {}).name)));
  const mapTeam = (t, lgName) => matchesMapTeam(t, lib, lgName);
  const mapLeague = lb => { if (lmap[lb]) return lmap[lb]; const n = matchesNormName(lb); return mine.find(x => matchesNormName(x) === n) || String(lb).split("|")[0].trim(); };
  const day0 = out.at.slice(0, 10), added = [];
  for (let i = 0; i <= Number(ai.daysAhead || 0); i++) {
    const day = new Date(Date.parse(day0 + "T00:00:00Z") + i * 864e5).toISOString().slice(0, 10);
    let src;
    try { src = await matchesFetchSource(day); } catch (e) { out.errors.push("الجلب التلقائي (" + day + "): " + e.message); continue; }
    for (const m of src.matches) {
      if (!ai.leagues.includes(m.league)) continue;
      const lgName = mapLeague(m.league), a = mapTeam(m.team1, lgName), b = mapTeam(m.team2, lgName);
      if (exist.has(tkey(m.time, a.name, b.name)) || exist.has(tkey(m.time, m.team1.name, m.team2.name))) continue;
      const rec = { league: mapLeague(m.league) + (ai.hidden ? " x" : ""), title: a.name + " × " + b.name, time: m.time, team1: { name: a.name, flag: a.flag || "" }, team2: { name: b.name, flag: b.flag || "" }, extra: false, channels: tpl ? tpl.channels.map(c => ({ name: c.name, url: c.url })) : [] };
      list.push(rec); exist.add(tkey(rec.time, a.name, b.name)); added.push(rec);
    }
  }
  out.imported = added.map(m => ({ title: matchesTitle(m), time: m.time }));
  if (!added.length) { if (!dry) await matchesMarkSeen(env, key); return; }
  if (dry) return;
  try {
    list.sort((x, y) => String(x.time).localeCompare(String(y.time)));
    await matchesSave(env, list, cur.sha, "Auto-import " + added.length + " match(es) from source", MATCHES_FILES.league);
    await matchesMarkSeen(env, key);
  } catch (e) { out.errors.push("الجلب التلقائي: " + (e.status === 409 ? "الملف تغيّر أثناء الحفظ، ستتم إعادة المحاولة" : e.message)); out.imported = []; }
}
async function matchesRunCron(env, dry) {
  const out = { at: matchesCairoNow(), dry: Boolean(dry), imported: [], published: [], alerts: [], errors: [], telegram: matchesTelegramReady(env) };
  const now = matchesMs(out.at);
  const { config } = await matchesLoadConfig(env);
  try { await matchesAutoImport(env, config, dry, out); } catch (e) { out.errors.push("الجلب التلقائي: " + (e && e.message)); }
  const all = [];
  for (const file of Object.values(MATCHES_FILES)) {
  let cur;
  try { cur = await matchesReadFile(env, null, file, true); } catch (e) { out.errors.push(file + ": " + e.message); continue; }
  if (!cur || !Array.isArray(cur.data)) continue;
  let list = cur.data;
  // 1) نشر تلقائي
  if (config.autoPublish.enabled) {
    const windowMs = Number(config.autoPublish.hoursBefore) * 3600e3;
    const changed = [];
    const next = list.map(m => {
      if (!matchesIsHidden(m)) return m;
      const st = matchesMs(m.time);
      if (!(st - now <= windowMs && now - st <= 3 * 3600e3)) return m;
      changed.push(m);
      return { ...m, league: String(m.league).replace(/\s+x\s*$/i, "") };
    });
    if (changed.length) {
      out.published.push(...changed.map(m => ({ title: matchesTitle(m) + (file === MATCHES_FILES.national ? " (منتخبات)" : ""), time: m.time })));
      if (!dry) {
        try { await matchesSave(env, next, cur.sha, "Auto-publish " + changed.length + " match(es) before kickoff", file); list = next; }
        catch (e) {
          if (e.status === 409) { // الملف تغيّر: أعد القراءة مرة واحدة
            cur = await matchesReadFile(env, null, file);
            const retry = cur.data.map(m => { const hit = changed.some(c => c.time === m.time && matchesTitle(c) === matchesTitle(m)); return hit && matchesIsHidden(m) ? { ...m, league: String(m.league).replace(/\s+x\s*$/i, "") } : m; });
            try { await matchesSave(env, retry, cur.sha, "Auto-publish " + changed.length + " match(es) before kickoff", file); list = retry; } catch (e2) { out.errors.push(e2.message); }
          } else out.errors.push(e.message);
        }
      } else list = next;
    }
  }
  all.push(...list);
  }
  // 2) تنبيهات
  if (config.alerts.enabled) {
    const horizon = Number(config.alerts.minutesBefore) * 60e3;
    const msgs = [];
    for (const m of all) {
      const st = matchesMs(m.time);
      if (!(st > now && st - now <= horizon)) continue;
      if (config.alerts.noChannels && !(m.channels || []).length) {
        const key = "nochan|" + m.time + "|" + matchesTitle(m);
        msgs.push({ key, text: "⚠️ <b>مباراة بدون قنوات</b>\n" + matchesEsc(matchesTitle(m)) + "\n🕒 " + matchesEsc(String(m.time).slice(11, 16)) + " (بتوقيت القاهرة) — بعد " + Math.round((st - now) / 60e3) + " دقيقة" });
      }
    }
    if (out.published.length && !dry) {
      const key = "pub|" + out.at.slice(0, 13) + "|" + out.published.map(p => p.time).join(",");
      msgs.push({ key, text: "✅ <b>نُشرت تلقائيًا في التطبيق</b>\n" + out.published.map(p => "• " + matchesEsc(p.title) + " — " + matchesEsc(String(p.time).slice(11, 16))).join("\n") });
    }
    for (const m of msgs) {
      out.alerts.push(m.text.split("\n")[0].replace(/<[^>]+>/g, "") + " — " + m.key.split("|").slice(-1)[0]);
      if (dry) continue;
      if (!matchesTelegramReady(env)) { if (!out.errors.includes("TELEGRAM غير مضبوط")) out.errors.push("TELEGRAM غير مضبوط"); continue; }
      if (await matchesSeen(env, m.key)) { out.alerts.pop(); continue; }
      try { await matchesTelegram(env, m.text); await matchesMarkSeen(env, m.key); } catch (e) { out.errors.push(e.message); }
    }
  }
  if (!dry) await matchesStoreLastRun(env, out);
  return out;
}

// ------------------------------------------------------------
// جلب مباريات اليوم من ysscores (الأسماء والشعارات بالعربي)
// ------------------------------------------------------------
const MATCHES_SRC_BASE = "https://api-ar.ysscores.com/api/matches/matches_date_get/";
const MATCHES_SRC_LOGO = "https://imgs.ysscores.com/teams/128/";
function matchesSrcLogo(img) {
  const f = String(img || "").trim();
  if (!f) return "";
  if (/^https?:\/\//i.test(f)) return f;
  return MATCHES_SRC_LOGO + (/\.(png|jpe?g|webp|svg)$/i.test(f) ? f : f + ".png");
}
const MATCHES_SRC_FALLBACK_IDS = '["99376","408340"]/[]/["8633"]';
function matchesCairoOffsetMin(date) {
  try {
    const d = new Date(date + "T12:00:00Z");
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Cairo", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(d).map(x => [x.type, x.value]));
    return (Number(p.hour) - 12) * 60 + Number(p.minute);
  } catch { return 120; }
}
function matchesCairoStamp(ms) {
  const d = new Date(ms);
  if (isNaN(d)) return "";
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Cairo", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(d).map(x => [x.type, x.value]));
  return p.year + "-" + p.month + "-" + p.day + "T" + (p.hour === "24" ? "00" : p.hour) + ":" + p.minute + ":00";
}
const MATCHES_TV_NAME_KEYS = ["title", "name", "title_ar", "name_ar", "channel_name", "channel_title", "channel", "ar_title", "text", "label"];
function matchesTvFlatten(v, out, depth) {
  if (depth > 3 || v == null) return;
  if (typeof v === "string") { const t = v.trim(); if (t && !/^https?:\/\//i.test(t) && !/^\d+$/.test(t)) out.push({ name: t, image: "" }); return; }
  if (Array.isArray(v)) { v.forEach(x => matchesTvFlatten(x, out, depth + 1)); return; }
  if (typeof v === "object") {
    const nk = MATCHES_TV_NAME_KEYS.find(k => typeof v[k] === "string" && v[k].trim() && !/^https?:\/\//i.test(v[k]));
    if (nk) { const im = v.image || v.logo || v.icon; out.push({ name: v[nk].trim(), image: typeof im === "string" ? im : "" }); return; }
    for (const k of Object.keys(v)) { if (typeof v[k] === "object") matchesTvFlatten(v[k], out, depth + 1); }
  }
}
function matchesSrcTvKeys(m) { return Object.keys(m || {}).filter(k => /chan|tv|broadcast|comm/i.test(k)); }
function matchesSrcTv(m) {
  const found = [];
  for (const k of matchesSrcTvKeys(m)) matchesTvFlatten(m[k], found, 0);
  const seen = new Set();
  return found.filter(x => x.name && !seen.has(x.name) && seen.add(x.name));
}
async function matchesSrcGet(path) {
  const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), 9000);
  try {
    const res = await fetch(MATCHES_SRC_BASE + path, { headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0 SUPER-TV-Admin" }, signal: ctl.signal });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const j = await res.json();
    if (!j || !Array.isArray(j.data)) throw new Error("شكل الرد غير متوقع");
    return j.data;
  } finally { clearTimeout(tm); }
}
async function matchesSrcDay(day, off) {
  const tries = [day + "/[]/[]/[]/D/" + off, day + "/" + MATCHES_SRC_FALLBACK_IDS + "/D/" + off];
  let data = null, err = "";
  for (const t of tries) {
    try { const d = await matchesSrcGet(t.replace(/\[/g, "%5B").replace(/\]/g, "%5D").replace(/"/g, "%22")); if (d.length) { data = d; break; } data = data || d; }
    catch (e) { err = e && e.name === "AbortError" ? "انتهت المهلة" : String(e && e.message || e); }
  }
  return { data, err };
}
async function matchesFetchSource(date) {
  const off = matchesCairoOffsetMin(date);
  const next = new Date(Date.parse(date + "T00:00:00Z") + 864e5).toISOString().slice(0, 10);
  const [r1, r2] = await Promise.all([matchesSrcDay(date, off), matchesSrcDay(next, off)]);
  if (r1.data === null && r2.data === null) throw Object.assign(new Error("تعذّر قراءة المصدر: " + (r1.err || r2.err)), { status: 502 });
  const seen = new Set(), data = [];
  for (const m of [...(r1.data || []), ...(r2.data || [])]) { const k = m.match_id || JSON.stringify(m); if (!seen.has(k)) { seen.add(k); data.push(m); } }
  const matches = [];
  for (const m of data) {
    const h = m.home_team || {}, a = m.away_team || {};
    if (!h.title || !a.title) continue;
    // نعتمد على الـ timestamp (UTC) ونحوّله لتوقيت القاهرة، لأن match_time يأتي بتوقيت المصدر (السعودية)
    const ts = Number(m.match_timestamp);
    const time = ts > 0 ? matchesCairoStamp(ts * 1000) : (m.match_date && m.match_time ? m.match_date + "T" + String(m.match_time).slice(0, 8) : "");
    if (!time || time.slice(0, 10) !== date) continue;
    matches.push({
      id: String(m.match_id || ""),
      league: String((m.championship && m.championship.title) || "").trim() || "بدون بطولة",
      time,
      live: Number(m.live) === 1,
      status: m.status == null ? null : Number(m.status),
      score: (m.home_scores != null && m.away_scores != null && m.home_scores !== "" && m.away_scores !== "") ? { h: Number(m.home_scores), a: Number(m.away_scores) } : null,
      minute: m.score_time != null ? String(m.score_time) : "",
      tv: matchesSrcTv(m),
      team1: { name: String(h.title).trim(), flag: matchesSrcLogo(h.image) },
      team2: { name: String(a.title).trim(), flag: matchesSrcLogo(a.image) }
    });
  }
  matches.sort((x, y) => x.time.localeCompare(y.time));
  const lg = new Map(); matches.forEach(m => lg.set(m.league, (lg.get(m.league) || 0) + 1));
  const keys = new Set(); let raw = "", withRaw = 0;
  for (const m of data) for (const k of matchesSrcTvKeys(m)) { keys.add(k); const v = m[k]; if (v != null && !(Array.isArray(v) && !v.length) && v !== "") { withRaw++; if (!raw) raw = JSON.stringify(v).slice(0, 300); } }
  const tvInfo = { keys: [...keys], total: matches.length, withTv: matches.filter(x => x.tv.length).length, rawFields: withRaw, sample: raw };
  return { leagues: [...lg.entries()].map(([label, count]) => ({ label, count })), matches, offset: off, tvInfo };
}

async function matchesAdminApi(request, env, url) {
  const p = url.pathname, method = request.method;
  try {
    if (p === "/api/admin/matches/config" && method === "GET") {
      const { config, sha } = await matchesLoadConfig(env);
      return json({ config, sha, lastRun: await matchesLoadLastRun(env), telegram: matchesTelegramReady(env) });
    }
    if (p === "/api/admin/matches/config" && method === "POST") {
      let body;
      try { body = await request.json(); } catch { return json({ error: "JSON غير صالح" }, 400); }
      const cfg = body && body.config;
      const err = validateMatchesConfig(cfg);
      if (err) return json({ error: err }, 400);
      const cur = await matchesLoadConfig(env);
      const base = request.headers.get("X-Base-Sha");
      if (base && cur.sha && base !== cur.sha) return json({ error: "تم تعديل الإعدادات من مكان آخر. حدّث الصفحة ثم أعد المحاولة.", currentSha: cur.sha }, 409);
      const clean = matchesNormalizeConfig(cfg);
      const saved = await matchesSave(env, clean, cur.sha, "Update matches config from SUPER LIVE TV Admin", MATCHES_CONFIG_PATH);
      return json({ status: "ok", message: "تم حفظ الإعدادات", sha: saved.sha });
    }
    if (p === "/api/admin/matches/run" && method === "POST") {
      let body = {};
      try { body = await request.json(); } catch {}
      return json(await matchesRunCron(env, body && body.dry !== false));
    }
    if (p === "/api/admin/matches/telegram-test" && method === "POST") {
      await matchesTelegram(env, "✅ <b>SUPER LIVE TV</b>\nتنبيهات المباريات شغالة.");
      return json({ status: "ok", message: "أُرسلت رسالة تجريبية إلى Telegram" });
    }
    if (p === "/api/admin/matches/source" && method === "GET") {
      const date = url.searchParams.get("date") || matchesCairoNow().slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: "تاريخ غير صالح" }, 400);
      return json({ date, ...(await matchesFetchSource(date)) });
    }
    if (p === "/api/admin/matches" && method === "GET") {
      const { data, sha } = await matchesReadFile(env, null, matchesFileOf(url));
      return json({ matches: data, sha });
    }
    if (p === "/api/admin/matches" && method === "POST") {
      let body;
      try { body = await request.json(); } catch { return json({ error: "JSON غير صالح" }, 400); }
      const list = Array.isArray(body) ? body : body && body.matches;
      const err = validateMatches(list);
      if (err) return json({ error: err }, 400);
      const file = matchesFileOf(url);
      const cur = await matchesReadFile(env, null, file);
      const base = request.headers.get("X-Base-Sha");
      if (base && base !== cur.sha) return json({ error: "تم تعديل الجدول من مكان آخر بعد تحميله. حدّث الصفحة ثم أعد التعديل.", currentSha: cur.sha }, 409);
      const saved = await matchesSave(env, list, cur.sha, body && body.message, file);
      return json({ status: "ok", message: "تم حفظ جدول المباريات في GitHub", sha: saved.sha, commit: saved.commit, count: list.length });
    }
    if (p === "/api/admin/matches/history" && method === "GET") {
      const sha = url.searchParams.get("sha");
      if (sha) {
        if (!/^[0-9a-f]{7,40}$/i.test(sha)) return json({ error: "رقم نسخة غير صالح" }, 400);
        const { data } = await matchesReadFile(env, sha, matchesFileOf(url));
        return json({ matches: data, sha });
      }
      const res = await matchesGh(env, "/commits?path=" + encodeURIComponent(matchesFileOf(url)) + "&sha=" + MATCHES_GH.branch + "&per_page=30");
      if (!res.ok) return json({ error: "تعذر قراءة السجل: " + res.status }, 502);
      const rows = await res.json();
      return json({ commits: rows.map(c => ({ sha: c.sha, message: (c.commit.message || "").split("\n")[0], date: c.commit.author && c.commit.author.date, author: c.commit.author && c.commit.author.name })) });
    }
    if (p === "/api/admin/matches/restore" && method === "POST") {
      let body;
      try { body = await request.json(); } catch { return json({ error: "JSON غير صالح" }, 400); }
      const sha = String(body && body.sha || "");
      if (!/^[0-9a-f]{7,40}$/i.test(sha)) return json({ error: "رقم نسخة غير صالح" }, 400);
      const file = matchesFileOf(url);
      const old = await matchesReadFile(env, sha, file);
      const err = validateMatches(old.data);
      if (err) return json({ error: "النسخة المختارة غير صالحة: " + err }, 400);
      const cur = await matchesReadFile(env, null, file);
      const saved = await matchesSave(env, old.data, cur.sha, "Restore matches to " + sha.slice(0, 7) + " from SUPER LIVE TV Admin", file);
      return json({ status: "ok", message: "تم استرجاع النسخة " + sha.slice(0, 7), sha: saved.sha, commit: saved.commit });
    }
  } catch (e) {
    return json({ error: e.message || "خطأ غير متوقع" }, e.status || 500);
  }
  return null;
}

// ============================================================
// VIEWER INCREMENT
// ============================================================

function incrementViewer(
  id
) {

  try {

    const old =
      VIEWERS_MEMORY.get(
        String(id)
      );

    const now =
      Date.now();

    if (
      !old ||
      !old.resetAt ||
      old.resetAt <= now
    ) {

      VIEWERS_MEMORY.set(
        String(id),
        {

          count: 1,

          resetAt:
            now + 60 * 1000,

          lastActivity:
            now

        }
      );

      return;

    }

    old.count += 1;

    old.lastActivity =
      now;

    VIEWERS_MEMORY.set(
      String(id),
      old
    );

  } catch (e) {

    console.error(
      "VIEWER MEMORY ERROR:",
      e
    );

  }

}

// ============================================================
// VIEWERS API
// ============================================================

async function viewersApi(
  request,
  env,
  url
) {

  const id =
    url.searchParams.get(
      "id"
    );

  if (!id) {

    return json(
      {
        error:
          "Missing id"
      },
      400
    );

  }

  const key =
    String(id);

  const data =
    VIEWERS_MEMORY.get(
      key
    );

  return json({

    [id]:
      data?.count || 0

  });

}

// ============================================================
// STATIC ASSETS
// ============================================================

async function serveAsset(
  request,
  env
) {

  if (!env.ASSETS) {

    return text(
      "Assets binding not configured",
      500
    );

  }

  return env.ASSETS.fetch(
    request
  );

}

// ============================================================
// MAIN WORKER
// ============================================================

function classifyViewerDevice(ua) {
  const s = String(ua || "").toLowerCase();
  // The official AppCreator24 app uses a custom User-Agent instead of a normal Android UA.
  if (/stvnew2026|stv2026|2026stv/.test(s)) return "Android (تطبيق SUPER LIVE TV)";
  if (/android|dalvik|exoplayer|stagefright/.test(s)) return "Android";
  if (/iphone|ipad|ipod|cfnetwork|applecoremedia/.test(s)) return "iPhone / iPad";
  if (/tizen|webos|smart-?tv|hbbtv|bravia|roku|aftb|fire ?tv/.test(s)) return "Smart TV";
  if (/windows/.test(s)) return "Windows";
  if (/macintosh|mac os/.test(s)) return "macOS";
  if (/linux/.test(s)) return "Linux";
  return "غير معروف";
}
function foreignPlayerInUA(s) {
  s = String(s || "").toLowerCase();
  const m = s.match(/vlc|kodi|iptv smarters|smarters|tivimate|ott navigator|ottplayer|ffmpeg|lavf|libav|curl|wget|python|postman|axios|node-fetch|go-http|aiohttp|httpie|gstreamer|mpv|potplayer|perfect player|gse|vidaa/);
  if (!m) return "";
  const map = { vlc: "VLC", kodi: "Kodi", smarters: "IPTV Smarters", "iptv smarters": "IPTV Smarters", tivimate: "TiviMate", ffmpeg: "FFmpeg", lavf: "FFmpeg", libav: "FFmpeg", curl: "curl", wget: "wget", python: "Python", postman: "Postman", mpv: "mpv", potplayer: "PotPlayer" };
  return map[m[0]] || m[0];
}
function classifyViewerApp(ua) {
  const s = String(ua || "").toLowerCase();
  // Recognize the app's configured security User-Agent.
  // مشغّل/أداة غريبة تضع User-Agent تطبيقك داخل نصها: غالبًا نسخة مقلَّدة
  const foreign = foreignPlayerInUA(s);
  if (/stvnew2026|stv2026|2026stv/.test(s)) return foreign ? "⚠ " + foreign + " (يحمل UA تطبيقك)" : "SUPER LIVE TV";
  if (/vlc/.test(s)) return "VLC";
  if (/iptv smarters|smarters/.test(s)) return "IPTV Smarters";
  if (/tivimate/.test(s)) return "TiviMate";
  if (/kodi/.test(s)) return "Kodi";
  if (/ott navigator|ottplayer/.test(s)) return "OTT Player";
  if (/exoplayer/.test(s)) return "مشغّل يعتمد ExoPlayer";
  if (/stagefright/.test(s)) return "مشغّل Android";
  if (/okhttp|dalvik/.test(s)) return "تطبيق Android (غير محدد)";
  if (/chrome|firefox|safari|edg\//.test(s)) return "متصفح";
  return "غير معروف";
}

// Durable Object-backed viewer sessions and persistent block list. No KV writes.
export class ViewerTracker {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const now = Date.now();
    const ACTIVE_MS = 2 * 60 * 1000;

    if (url.pathname === "/block" && request.method === "POST") {
      let body; try { body = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
      const sessionId = String(body.sessionId || "");
      if (!/^[a-f0-9]{64}$/i.test(sessionId)) return json({ error: "Invalid sessionId" }, 400);
      const viewer = await this.state.storage.get("viewer:" + sessionId);
      const record = { sessionId, ip: String(viewer?.ip || ""), ua: String(viewer?.ua || ""),
        device: classifyViewerDevice(viewer?.ua || ""), app: classifyViewerApp(viewer?.ua || ""),
        ch: String(viewer?.ch || ""), country: String(viewer?.country || ""), city: String(viewer?.city || ""),
        org: String(viewer?.org || ""), blockedAt: Number(body.now) || now, note: String(body.note || "").slice(0, 200) };
      await this.state.storage.put("blocked:" + sessionId, record);
      return json({ status: "ok", blocked: true });
    }
    if (url.pathname === "/unblock" && request.method === "POST") {
      let body; try { body = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
      const sessionId = String(body.sessionId || "");
      if (!/^[a-f0-9]{64}$/i.test(sessionId)) return json({ error: "Invalid sessionId" }, 400);
      await this.state.storage.delete("blocked:" + sessionId);
      return json({ status: "ok", blocked: false });
    }
    if (url.pathname === "/blocked" && request.method === "GET") {
      const all = await this.state.storage.list({ prefix: "blocked:", limit: 2000 });
      const blocked = [...all.values()].sort((a, b) => Number(b.blockedAt) - Number(a.blockedAt));
      return json({ status: "ok", blocked, count: blocked.length });
    }
    if (url.pathname === "/is-blocked" && request.method === "POST") {
      let body; try { body = await request.json(); } catch { return json({ blocked: false }, 400); }
      const sessionId = String(body.sessionId || "");
      if (!/^[a-f0-9]{64}$/i.test(sessionId)) return json({ blocked: false });
      const record = await this.state.storage.get("blocked:" + sessionId);
      return json({ blocked: Boolean(record), record: record || null });
    }

    if (url.pathname === "/heartbeat" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
      const sessionId = String(body.sessionId || "");
      const channelId = String(body.channelId || "");
      if (!/^[a-f0-9]{64}$/i.test(sessionId)) {
        return json({ error: "Invalid session data" }, 400);
      }

      const blocked = await this.state.storage.get("blocked:" + sessionId);
      if (blocked) return json({ error: "الجهاز محظور", blocked: true }, 403);
      const key = "viewer:" + sessionId;
      const existing = await this.state.storage.get(key);
      // Segment requests refresh activity but do not create an unknown session.
      if (!channelId && !existing) return json({ status: "ignored", reason: "session-not-found" });
      // Avoid repeated Durable Object storage work. Refresh at most once per
      // 60 seconds unless the viewer switches channels.
      if (existing &&
          (!channelId || channelId === String(existing.ch || "")) &&
          now - Number(existing.lastSeen || 0) < 60000) {
        return json({ status: "ok", throttled: true });
      }
      const previousLastSeen = Number(existing?.lastSeen || 0);
      const gapMs = previousLastSeen > 0 ? now - previousLastSeen : 0;
      const isNewVisit = !existing || gapMs > ACTIVE_MS;
      // Accumulate only verified heartbeat intervals. A long disconnect is never
      // counted as watching time; a single gap contributes at most 30 seconds.
      const creditedMs = existing && gapMs >= 15000 && gapMs <= ACTIVE_MS
        ? Math.min(gapMs, 30000)
        : 0;
      const watchedMs = Math.max(0, Number(existing?.watchedMs || 0)) + creditedMs;
      const sessionWatchedMs = (isNewVisit ? 0 : Math.max(0, Number(existing?.sessionWatchedMs || 0))) + creditedMs;
      const dateKey = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(Number(body.now) || now));
      const record = {
        sessionId,
        ip: String(body.ip || existing?.ip || ""),
        ua: String(body.ua || existing?.ua || "").slice(0, 512),
        device: classifyViewerDevice(body.ua || existing?.ua || ""),
        app: classifyViewerApp(body.ua || existing?.ua || ""),
        ch: channelId || existing?.ch,
        firstSeen: existing?.firstSeen || Number(body.now) || now,
        sessionStartedAt: isNewVisit ? (Number(body.now) || now) : (Number(existing?.sessionStartedAt) || Number(body.now) || now),
        watchedMs,
        sessionWatchedMs,
        // Throttle durable writes to once every 60 seconds per viewer session.
        lastSeen: existing &&
          (!channelId || channelId === String(existing.ch || "")) &&
          now - Number(existing.lastSeen || 0) < 60000
          ? existing.lastSeen
          : (Number(body.now) || now),
        lastSeenDate: dateKey,
        country: String(body.country || existing?.country || "").slice(0, 80),
        city: String(body.city || existing?.city || "").slice(0, 100),
        org: String(body.org || existing?.org || "").slice(0, 160),
        name: channelId,
        group: ""
      };
      record.visitCount = Number(existing?.visitCount || 0) + (isNewVisit ? 1 : 0);
      record.channelsSeen = Array.isArray(existing?.channelsSeen) ? existing.channelsSeen : [];
      if (channelId && !record.channelsSeen.includes(channelId)) record.channelsSeen.push(channelId);
      record.channelsSeen = record.channelsSeen.slice(-100);
      await this.state.storage.put(key, record);
      if (isNewVisit) {
        const visitKey = "visit:" + String(Number(body.now) || now).padStart(13, "0") + ":" + sessionId;
        await this.state.storage.put(visitKey, {
          sessionId, at: Number(body.now) || now, date: dateKey, channelId: channelId || existing?.ch || "",
          ip: record.ip, ua: record.ua, device: record.device, app: record.app,
          country: record.country, city: record.city, org: record.org
        });
      }
      if (!existing || existing.lastSeenDate !== dateKey) {
        await this.state.storage.put("day:" + dateKey + ":" + sessionId, { sessionId, date: dateKey });
      }
      return json({ status: "ok", newVisit: isNewVisit });
    }

    if (url.pathname === "/history" && request.method === "GET") {
      const all = await this.state.storage.list({ prefix: "viewer:", limit: 10000 });
      const blockedAll = await this.state.storage.list({ prefix: "blocked:", limit: 2000 });
      const blocked = [...blockedAll.values()].sort((a, b) => Number(b.blockedAt) - Number(a.blockedAt));
      const blockedIds = new Set(blocked.map(v => String(v.sessionId)));
      const viewers = [...all.values()].filter(v => v && v.sessionId)
        .map(v => ({ ...v, blocked: blockedIds.has(String(v.sessionId)) }))
        .sort((a, b) => Number(b.lastSeen || 0) - Number(a.lastSeen || 0));
      const limit = Math.max(1, Math.min(2000, Number(url.searchParams.get("limit")) || 500));
      const visits = await this.state.storage.list({ prefix: "visit:", limit: 10000 });
      const nowMs = Date.now(), dayMs = 24 * 60 * 60 * 1000;
      const cairoDateKey = (value) => new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(value));
      const todayKey = cairoDateKey(nowMs);
      const [year, month, day] = todayKey.split("-").map(Number);
      const todayUtc = Date.UTC(year, month - 1, day);
      const yesterdayKey = new Date(todayUtc - dayMs).toISOString().slice(0, 10);
      const weekKeys = new Set(Array.from({ length: 7 }, (_, i) => new Date(todayUtc - i * dayMs).toISOString().slice(0, 10)));
      const monthKeys = new Set(Array.from({ length: 30 }, (_, i) => new Date(todayUtc - i * dayMs).toISOString().slice(0, 10)));
      let todayVisits = 0, yesterdayVisits = 0, weekVisits = 0, monthVisits = 0;
      const todayUnique = new Set(), yesterdayUnique = new Set(), weekUnique = new Set(), monthUnique = new Set();
      const activityHeatmap = Array.from({ length: 7 }, () => Array(24).fill(0));
      for (const v of visits.values()) {
        const at = Number(v.at || 0);
        const dateKey = v.date || (at > 0 ? cairoDateKey(at) : "");
        if (dateKey === todayKey) { todayVisits++; todayUnique.add(v.sessionId); }
        if (dateKey === yesterdayKey) { yesterdayVisits++; yesterdayUnique.add(v.sessionId); }
        if (weekKeys.has(dateKey)) { weekVisits++; weekUnique.add(v.sessionId); }
        if (monthKeys.has(dateKey)) { monthVisits++; monthUnique.add(v.sessionId); }
        if (at > 0 && at <= nowMs) {
          const date = new Date(at);
          activityHeatmap[date.getUTCDay()][date.getUTCHours()]++;
        }
      }
      const dailyKeys = await this.state.storage.list({ prefix: "day:" + todayKey + ":", limit: 10000 });
      const yesterdayKeys = await this.state.storage.list({ prefix: "day:" + yesterdayKey + ":", limit: 10000 });
      const weekDaily = await this.state.storage.list({ prefix: "day:", limit: 10000 });
      const dailyUnique = new Set(Array.from(dailyKeys.values(), v => v.sessionId));
      const yesterdayDailyUnique = new Set(Array.from(yesterdayKeys.values(), v => v.sessionId));
      for (const v of weekDaily.values()) if (weekKeys.has(v.date)) weekUnique.add(v.sessionId);
      for (const v of weekDaily.values()) if (monthKeys.has(v.date)) monthUnique.add(v.sessionId);
      return json({
        status: "ok", totalHistoricalViewers: viewers.length, totalVisits: visits.size,
        todayVisits, yesterdayVisits, weekVisits, monthVisits,
        todayUniqueViewers: Math.max(todayUnique.size, dailyUnique.size),
        yesterdayUniqueViewers: Math.max(yesterdayUnique.size, yesterdayDailyUnique.size),
        weekUniqueViewers: weekUnique.size, monthUniqueViewers: monthUnique.size,
        statsTimezone: "Africa/Cairo",
        activityHeatmap, activityHeatmapTimezone: "UTC",
        viewers: viewers.slice(0, limit).map(v => ({...v, device: v.device || classifyViewerDevice(v.ua), app: v.app || classifyViewerApp(v.ua)})),
        blocked, blockedCount: blocked.length,
        timestamp: new Date().toISOString()
      });
    }

    if (url.pathname === "/list" && request.method === "GET") {
      const all = await this.state.storage.list({ prefix: "viewer:", limit: 2000 });
      const blockedAll = await this.state.storage.list({ prefix: "blocked:", limit: 2000 });
      const blocked = [...blockedAll.values()].sort((a, b) => Number(b.blockedAt) - Number(a.blockedAt));
      const blockedIds = new Set(blocked.map(v => String(v.sessionId)));
      const viewers = [];
      for (const [, v] of all) {
        if (!v || now - Number(v.lastSeen || 0) > ACTIVE_MS) continue;
        viewers.push({ ...v, blocked: blockedIds.has(String(v.sessionId)) });
      }
      viewers.sort((a, b) => Number(b.lastSeen) - Number(a.lastSeen));
      return json({ serverTime: now, viewers, activeSessions: viewers.length, blocked, blockedCount: blocked.length });
    }

    return json({ error: "Not found" }, 404);
  }
}

export default {

  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      matchesRunCron(env, false).catch(e => console.error("MATCHES CRON ERROR", e && e.message))
    );
  },

  async fetch(
    request,
    env
  ) {

    const url =
      new URL(
        request.url
      );

    // Always serve the latest admin HTML directly and prevent browser/CDN caching.
    // This only affects the admin page; playback routes and KV bindings are unchanged.
    if (
      url.pathname === "/admin" ||
      url.pathname === "/admin/" ||
      url.pathname === "/admin.html"
    ) {
      const assetUrl = new URL(request.url);
      assetUrl.pathname = "/admin.html";
      const assetResponse = await env.ASSETS.fetch(
        new Request(assetUrl.toString(), request)
      );
      const headers = new Headers(assetResponse.headers);
      headers.set("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
      headers.set("Pragma", "no-cache");
      headers.set("Expires", "0");
      return new Response(assetResponse.body, {
        status: assetResponse.status,
        statusText: assetResponse.statusText,
        headers
      });
    }

    // ========================================================
    // CLEAN OLD MEMORY DATA
    // ========================================================

    cleanupRateLimitMemory();

    // ========================================================
    // CORS
    // ========================================================

    if (
      request.method ===
      "OPTIONS"
    ) {

      return new Response(
        null,
        {

          status: 204,

          headers: {

            "Access-Control-Allow-Origin":
              "*",

            "Access-Control-Allow-Methods":
              "GET,POST,OPTIONS",

            "Access-Control-Allow-Headers":
              "*"

          }

        }
      );

    }

    // ========================================================
    // ADMIN API (must be routed before playback endpoints)
    // ========================================================

    if (url.pathname.startsWith("/api/admin/")) {
      return adminApi(request, env, url);
    }

    // ========================================================
    // CHANNELS
    // ========================================================

    if (
      url.pathname ===
      "/api/channels"
    ) {

      return channelsApi(
        request,
        env
      );

    }

    // ========================================================
    // PLAY
    // ========================================================

    if (
      url.pathname ===
      "/api/play.m3u8"
    ) {

      return playApi(
        request,
        env,
        url
      );

    }

    // ========================================================
    // RAW STREAM PASSTHROUGH (FLV / NON-HLS)
    // ========================================================

    if (
      url.pathname ===
      "/api/play.flv"
    ) {

      return playApi(
        request,
        env,
        url,
        true
      );

    }

    // ========================================================
    // HIDDEN HLS PROXY
    // ========================================================

    if (
      url.pathname ===
      "/api/hls"
    ) {

      return hlsApi(
        request,
        env,
        url
      );

    }

    // ========================================================
    // PLAYLIST
    // ========================================================

    if (
      url.pathname ===
      "/api/playlist.m3u"
    ) {

      return playlistApi(
        request,
        env,
        url
      );

    }

    // ========================================================
    // PROXY M3U8
    // ========================================================

    if (
      url.pathname ===
      "/api/proxy.m3u8"
    ) {

      return proxyM3u8Api(
        request,
        env,
        url
      );

    }

    // ========================================================
    // TS
    // ========================================================

    if (
      url.pathname ===
      "/api/ts"
    ) {

      return tsApi(
        request,
        env,
        url
      );

    }

    // ========================================================
    // SAVE
    // ========================================================

    if (
      url.pathname ===
      "/api/save"
    ) {

      return saveApi(
        request,
        env
      );

    }

    // ========================================================
    // VIEWERS
    // ========================================================

    if (
      url.pathname ===
      "/api/viewers"
    ) {

      return viewersApi(
        request,
        env,
        url
      );

    }

    // ========================================================
    // ADMIN
    // ========================================================

    if (
      url.pathname ===
      "/admin"
    ) {

      const adminUrl =
        new URL(
          "/admin.html",
          request.url
        );

      return serveAsset(
        new Request(
          adminUrl,
          request
        ),
        env
      );

    }

    // ========================================================
    // STATIC
    // ========================================================

    return serveAsset(
      request,
      env
    );

  }

};
