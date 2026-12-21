// 팬싸 레이더 텔레그램 봇 (Cloudflare Worker)
// - 사람들이 봇에 보내는 명령(/add 아이브 등)을 받아 구독 목록을 D1(DB, schema.sql)에 저장한다. 구독 정보는 공개 저장소에 두지 않는다.
//   (처음엔 KV였는데 무료 쓰기 한도가 하루 1,000번이라 D1(하루 10만 번)으로 옮김)
// - 수집 서버(GitHub Actions)가 /subscribers 로 구독 목록을 받아 가서 사람별로 알림을 보낸다.
//   봇을 차단한 사람은 수집 서버가 /unsubscribe 로 알려 주면 지운다.
//
// 비밀 값(wrangler secret): TELEGRAM_TOKEN(봇 토큰), WEBHOOK_SECRET(텔레그램→워커 확인용), EXPORT_KEY(수집 서버 확인용),
//   ADMIN_CHAT_ID(관리자 = 테스트 알림·수집 이상 알림 받는 사람)

const EVENTS_URL = "https://raw.githubusercontent.com/zerotoeighty/fansign-radar/data/events.json";
const MAX_ARTISTS = 50;

const HELP = [
  "📡 <b>팬싸 레이더</b>",
  "음반 판매처 20곳의 팬사인회(대면·영상통화) 새 공지를 알려 드려요.",
  "",
  "<b>쓰는 법</b>",
  "/add 아이브 — 아티스트 추가 (쉼표로 여러 명: <code>/add 아이브, NMIXX</code>)",
  "/del 아이브 — 빼기",
  "/list — 내 목록 (버튼으로 빼기)",
  "/all — 아티스트 상관없이 모든 새 공지 받기 (켜기/끄기)",
  "/overseas — 해외 팬싸도 받기 (켜기/끄기)",
  "/remind — 응모 마감·당첨자 발표 알림, 마감 1시간 전 알림 (켜기/끄기, 기본 켜짐)",
  "/today — 오늘 마감·오늘 발표하는 내 아티스트 팬싸",
  "/now — 지금 응모 중인 아티스트 보기",
  "/stop — 알림 그만 받기 (목록 삭제)",
  "",
  "이름은 영문·한글 아무거나 넣어도 돼요. 같은 팀은 하나로 묶어 저장해요 (EUNHA SINB UMJI = 은하 신비 엄지).",
  "영문 이름은 단어 단위로 맞춰요 (IVE ≠ DRIVE). 한글은 띄어쓰기 상관없어요.",
  "새 공지는 매시 확인해요. 등록한 아티스트는 응모 마감 날(오전 마감이면 전날 저녁)과 당첨자 발표 날 아침에 한 번 더, 응모 마감 1시간 전에 또 한 번 알려 드려요.",
  "",
  "🌐 전체 목록·캘린더: https://fansign-radar.pages.dev",
  "🔒 저장하는 건 텔레그램 채팅 ID와 등록한 아티스트뿐이에요. /stop 하면 바로 지워져요.",
].join("\n");

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return r.json();
}

const say = (env, chat, text, extra = {}) =>
  tg(env, "sendMessage", { chat_id: chat, text, parse_mode: "HTML", disable_web_page_preview: true, ...extra });

// ── 저장소 (D1) ──
async function getSub(env, chat) {
  const r = await env.DB.prepare("SELECT artists, all_on, overseas, remind, joined FROM subs WHERE chat_id = ?").bind(String(chat)).first();
  if (!r) return { artists: [], all: false, overseas: false, remind: true, joined: null };
  return { artists: JSON.parse(r.artists || "[]"), all: !!r.all_on, overseas: !!r.overseas, remind: r.remind !== 0, joined: r.joined };
}
const putSub = (env, chat, sub) =>
  env.DB.prepare(`INSERT INTO subs (chat_id, artists, all_on, overseas, joined, updated, remind) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
    ON CONFLICT(chat_id) DO UPDATE SET artists = ?2, all_on = ?3, overseas = ?4, joined = COALESCE(subs.joined, ?5), updated = ?6, remind = ?7`)
    .bind(String(chat), JSON.stringify(sub.artists || []), sub.all ? 1 : 0, sub.overseas ? 1 : 0, sub.joined || new Date().toISOString(), new Date().toISOString(), sub.remind === false ? 0 : 1)
    .run();
const delSub = (env, chat) => env.DB.prepare("DELETE FROM subs WHERE chat_id = ?").bind(String(chat)).run();

function listMessage(sub) {
  const lines = ["📋 <b>내 알림 목록</b>"];
  if (sub.all) lines.push("• 모든 새 공지 받기: <b>켜짐</b>");
  lines.push(sub.artists.length ? sub.artists.map((a) => `• ${esc(a)}`).join("\n") : "(아티스트 없음 — /add 아이브 처럼 추가해 주세요)");
  lines.push(`• 해외 팬싸: ${sub.overseas ? "받음" : "안 받음"}`);
  lines.push(`• 마감·발표 알림: ${sub.remind === false ? "꺼짐" : "켜짐"} (/remind)`);
  const keyboard = sub.artists.map((a, i) => [{ text: `✕ ${a}`, callback_data: `del:${i}` }]);
  return { text: lines.join("\n"), extra: keyboard.length ? { reply_markup: { inline_keyboard: keyboard } } : {} };
}

const splitNames = (s) =>
  s.split(/[,，\n]/).map((x) => x.trim().replace(/\s+/g, " ")).filter((x) => x && x.length <= 40);

// 아티스트 이름 통일: 영문·한글·붙여 쓰기·쉼표 표기(은하, 신비, 엄지) 어느 것으로 넣어도
// 수집 서버가 쓰는 하나의 이름 「영문 (한글)」로 저장한다. (radar/artist.py와 같은 key 규칙)
const FIX_URL = "https://raw.githubusercontent.com/zerotoeighty/fansign-radar/main/artist_fix.json";
const NAMES_URL = "https://raw.githubusercontent.com/zerotoeighty/fansign-radar/data/artist_names.json";
const akey = (s) => String(s || "").toLowerCase().replace(/[^0-9a-z가-힣]/g, "");
const pairOf = (c) => { const m = String(c).match(/^(.+?)\s*\(([^()]+)\)$/); return m ? [m[1].trim(), m[2].trim()] : [String(c)]; };
const getJSON = async (u) => { try { const r = await fetch(u, { cf: { cacheTtl: 300 } }); return r.ok ? await r.json() : null; } catch { return null; } };

async function aliasMap() {
  const map = new Map();
  const add = (k, c) => { const x = akey(k); if (x && !map.has(x)) map.set(x, c); };
  const addAll = (c) => { add(c, c); for (const p of pairOf(c)) add(p, c); };
  const [fix, data, names] = await Promise.all([getJSON(FIX_URL), getJSON(EVENTS_URL), getJSON(NAMES_URL)]);
  for (const [k, v] of Object.entries(fix || {})) if (!k.startsWith("_")) { addAll(v); add(k, v); }   // 사용자가 정한 이름이 먼저
  for (const e of (data && data.events) || []) if (e.artist) addAll(e.artist);
  for (const [ko, ens] of Object.entries((names && names.ko2en) || {})) {
    const top = Object.entries(ens).sort((a, b) => b[1] - a[1])[0];
    if (!top) continue;
    const c = map.get(akey(ko)) || map.get(akey(top[0])) || `${top[0]} (${(names.ko_pretty || {})[ko] || ko})`;
    add(ko, c); for (const en of Object.keys(ens)) add(en, c);
  }
  return map;
}
const canon = (map, n) => map.get(akey(n)) || n;

// 쉼표로 나눈 조각이 이어서 한 이름이면(은하, 신비, 엄지) 하나로 묶는다
function resolveNames(arg, map) {
  const whole = map.get(akey(arg));
  if (whole) return [whole];
  const parts = splitNames(arg), out = [];
  for (let i = 0; i < parts.length; i++) {
    let hit = null;
    for (let j = parts.length; j > i; j--) {
      const c = map.get(akey(parts.slice(i, j).join("")));
      if (c) { hit = c; i = j - 1; break; }
    }
    out.push(hit || parts[i]);
  }
  const seen = new Set();
  return out.filter((n) => { const k = akey(n) || n; return seen.has(k) ? false : (seen.add(k), true); });
}

// 추가한 뒤 답: 방금 넣은 이름 + 지금 받는 전체 목록 (「3팀」이 방금 넣은 이름이 셋으로 나뉜 것처럼 읽히지 않게)
const nowList = (sub) => `지금 받는 아티스트 (${sub.artists.length}팀): ${sub.artists.map(esc).join(", ")}`;

async function nowOpen(env) {
  try {
    const r = await fetch(EVENTS_URL, { cf: { cacheTtl: 300 } });
    const data = await r.json();
    const names = new Map();
    for (const e of data.events || []) {
      if (e.status === "open" || e.status === "unknown") names.set(e.artist, (names.get(e.artist) || 0) + 1);
    }
    if (!names.size) return "지금 응모 중인 팬싸가 없어요.";
    const list = [...names.keys()].sort((a, b) => a.localeCompare(b, "ko"));
    return `🟢 <b>지금 응모 중</b> (${list.length}팀)\n` + list.map(esc).join(", ") + "\n\n이름 그대로 /add 하시면 돼요.";
  } catch {
    return "목록을 불러오지 못했어요. 잠시 뒤에 다시 해 주세요.";
  }
}

// 웹 app.js favMatch와 같은 규칙: 영문은 단어 단위(IVE ≠ DRIVE), 한글은 띄어쓰기 무시
function favMatch(text, f) {
  const pr = String(f || "").trim().match(/^(.+?)\s*\(([^()]+)\)$/);   // 「영문 (한글)」은 둘 중 하나만 맞아도
  if (pr) return favMatch(text, pr[1]) || favMatch(text, pr[2]);
  f = String(f || "").trim().toLowerCase(); if (!f) return false;
  const t = String(text).toLowerCase();
  if (/^[a-z0-9 .&'!:\-]+$/.test(f)) {
    const safe = f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp("(?<![a-z0-9])" + safe + "(?![a-z0-9])").test(t);
  }
  return t.replace(/\s+/g, "").includes(f.replace(/\s+/g, ""));
}
const kstDay = (d) => new Date(d.getTime() + 9 * 3600e3).toISOString().slice(0, 10);
const hhmm = (d) => new Date(d.getTime() + 9 * 3600e3).toISOString().slice(11, 16);

// /today — 내 아티스트 중 오늘 응모 마감·오늘 당첨자 발표
async function todayList(env, sub) {
  try {
    const data = await (await fetch(EVENTS_URL, { cf: { cacheTtl: 300 } })).json();
    const now = new Date(), today = kstDay(now);
    const mine = (data.events || []).filter((e) => (!e.overseas || sub.overseas) &&
      (sub.all || sub.artists.some((f) => favMatch(`${e.artist} ${e.title}`, f))));
    const line = (e, when, verb) => `• <b>${esc(e.artist)}</b> (${esc(e.store)}) — <b>${when} ${verb}</b>${e.event_date ? ` · 행사 ${e.event_date.slice(5).replace("-", "/")}` : ""} <a href="${esc(e.url)}">원문</a>`;
    const seen = new Set();
    const once = (k) => (seen.has(k) ? false : (seen.add(k), true));
    const ends = mine.filter((e) => e.status === "open" && e.apply_end && kstDay(new Date(e.apply_end)) === today && new Date(e.apply_end) > now)
      .sort((a, b) => a.apply_end.localeCompare(b.apply_end))
      .filter((e) => once(`e|${e.artist}|${e.store}|${e.apply_end}`))
      .map((e) => line(e, hhmm(new Date(e.apply_end)), "마감"));
    const winDay = (w) => (w.length === 10 ? w : kstDay(new Date(w)));   // 날짜만 있는 발표일도 있음
    const wins = mine.filter((e) => e.winner && winDay(e.winner) === today)
      .filter((e) => once(`w|${e.artist}|${e.store}|${e.winner}`))
      .map((e) => { const t = e.winner.length === 10 ? "00:00" : hhmm(new Date(e.winner)); return line(e, t === "00:00" ? "오늘" : t, "발표"); });
    if (!sub.all && !sub.artists.length) return "등록한 아티스트가 없어요. /add 아이브 처럼 먼저 추가해 주세요.";
    if (!ends.length && !wins.length) return "📭 오늘 마감하거나 발표하는 내 아티스트 팬싸가 없어요.\n전체 목록: https://fansign-radar.pages.dev/#today";
    const out = [];
    const cap = (list) => list.slice(0, 25).join("\n") + (list.length > 25 ? `\n…외 ${list.length - 25}건 (https://fansign-radar.pages.dev/#today)` : "");
    if (ends.length) out.push(`⏰ <b>오늘 응모 마감</b> (${ends.length})\n` + cap(ends));
    if (wins.length) out.push(`🎉 <b>오늘 당첨자 발표</b> (${wins.length})\n` + cap(wins));
    return out.join("\n\n");
  } catch {
    return "목록을 불러오지 못했어요. 잠시 뒤에 다시 해 주세요.";
  }
}

async function handleMessage(env, msg) {
  const chat = msg.chat.id;
  if (msg.chat.type !== "private") return; // 개인 대화에서만
  const text = (msg.text || "").trim();
  const m = text.match(/^\/(\w+)(?:@\w+)?\s*([\s\S]*)$/);
  const cmd = m ? m[1].toLowerCase() : "";
  const arg = m ? m[2].trim() : text;
  const sub = await getSub(env, chat);

  if (cmd === "start" && /^[A-Za-z0-9]{6,16}$/.test(arg)) {
    const row = await env.DB.prepare("SELECT artists FROM links WHERE code = ? AND expires > ?").bind(arg, Date.now()).first();
    const amap = await aliasMap();
    const linked = row ? [...new Set(JSON.parse(row.artists).map((n) => canon(amap, n)))] : [];
    if (linked.length) {
      const have = new Set(sub.artists.map((a) => akey(canon(amap, a)) || a));
      const added = linked.filter((n) => !have.has(akey(n) || n));
      sub.artists = [...sub.artists, ...added].slice(0, MAX_ARTISTS);
      await putSub(env, chat, { ...sub, joined: sub.joined || new Date().toISOString() });
      await say(env, chat, HELP);
      return say(env, chat, `✅ 웹에서 고른 관심 아티스트를 등록했어요${added.length ? `: ${added.map(esc).join(", ")}` : " (이미 다 있어요)"}
${nowList(sub)} (/list)`);
    }
  }
  if (cmd === "start" || cmd === "help") {
    if (!sub.joined) await putSub(env, chat, { ...sub, joined: new Date().toISOString() });
    return say(env, chat, HELP);
  }
  if (!cmd) return say(env, chat, "아티스트를 추가하려면 앞에 /add 를 붙여 주세요. 예: <code>/add 아이브</code>\n사용법은 /help");
  if (cmd === "add") {
    const amap = await aliasMap();
    const names = resolveNames(arg, amap);
    if (!names.length) return say(env, chat, "아티스트 이름을 같이 보내 주세요. 예: <code>/add 아이브</code>");
    const have = new Set(sub.artists.map((a) => akey(canon(amap, a)) || a));
    const added = names.filter((n) => !have.has(akey(n) || n));
    sub.artists = [...sub.artists, ...added].slice(0, MAX_ARTISTS);
    await putSub(env, chat, { ...sub, joined: sub.joined || new Date().toISOString() });
    return say(env, chat, added.length ? `✅ 추가했어요: ${added.map(esc).join(", ")}\n${nowList(sub)} (/list)` : `이미 목록에 있어요.\n${nowList(sub)} (/list)`);
  }
  if (cmd === "del") {
    const amap = await aliasMap();
    const names = new Set([...resolveNames(arg, amap), ...splitNames(arg)].map((n) => akey(n) || n));
    const before = sub.artists.length;
    sub.artists = sub.artists.filter((a) => !names.has(akey(a) || a) && !names.has(akey(canon(amap, a)) || a));
    await putSub(env, chat, sub);
    return say(env, chat, before !== sub.artists.length ? "🗑 뺐어요. (/list)" : "목록에 없는 이름이에요. /list 에서 버튼으로 빼도 돼요.");
  }
  if (cmd === "list") {
    const { text: t, extra } = listMessage(sub);
    return say(env, chat, t, extra);
  }
  if (cmd === "all") {
    sub.all = !sub.all;
    await putSub(env, chat, sub);
    return say(env, chat, sub.all ? "🔔 모든 새 공지를 받아요. (다시 /all 하면 꺼져요)" : "🔕 이제 목록의 아티스트만 받아요.");
  }
  if (cmd === "overseas") {
    sub.overseas = !sub.overseas;
    await putSub(env, chat, sub);
    return say(env, chat, sub.overseas ? "🌏 해외 팬싸도 받아요." : "해외 팬싸는 받지 않아요.");
  }
  if (cmd === "remind") {
    sub.remind = sub.remind === false;
    await putSub(env, chat, sub);
    return say(env, chat, sub.remind ? "⏰ 응모 마감·당첨자 발표 알림과 마감 1시간 전 알림을 받아요. (다시 /remind 하면 꺼져요)" : "🔕 마감·발표 알림과 마감 1시간 전 알림을 껐어요. 새 공지 알림은 그대로 와요.");
  }
  if (cmd === "today") return say(env, chat, await todayList(env, sub));
  if (cmd === "now") return say(env, chat, await nowOpen(env));
  if (cmd === "stop") {
    await delSub(env, chat);
    return say(env, chat, "알림을 멈추고 목록을 지웠어요. 다시 받으려면 /start");
  }
  return say(env, chat, "모르는 명령이에요.\n\n" + HELP);
}

async function handleCallback(env, cq) {
  const chat = cq.message.chat.id;
  const sub = await getSub(env, chat);
  const m = /^del:(\d+)$/.exec(cq.data || "");
  if (m && sub.artists[+m[1]] !== undefined) {
    const gone = sub.artists.splice(+m[1], 1)[0];
    await putSub(env, chat, sub);
    const { text, extra } = listMessage(sub);
    await tg(env, "editMessageText", { chat_id: chat, message_id: cq.message.message_id, text, parse_mode: "HTML", ...extra });
    return tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: `${gone} 뺐어요` });
  }
  return tg(env, "answerCallbackQuery", { callback_query_id: cq.id });
}

async function allSubscribers(env) {
  const { results } = await env.DB.prepare("SELECT chat_id, artists, all_on, overseas, remind FROM subs WHERE all_on = 1 OR artists != '[]'").all();
  return results.map((r) => ({ chat_id: r.chat_id, artists: JSON.parse(r.artists || "[]"), all: !!r.all_on, overseas: !!r.overseas, remind: r.remind !== 0 }));
}

const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8" } });
// 비밀 값이 비어 있으면(다른 이름으로 잘못 배포된 사본 등) 무조건 거절
const keyOk = (req, env) => !!env.EXPORT_KEY && env.EXPORT_KEY.length >= 20 && req.headers.get("authorization") === `Bearer ${env.EXPORT_KEY}`;

// ── 예비 장치: GitHub 예약 실행이 빠지면 대신 깨우기 (매시 25분, 비밀 GITHUB_TOKEN이 있을 때만) ──
const GH_REPO = "zerotoeighty/fansign-radar";
async function backupDispatch(env, force = false) {
  if (!env.GITHUB_TOKEN) return "토큰 없음";
  const h = { authorization: `Bearer ${env.GITHUB_TOKEN}`, accept: "application/vnd.github+json", "user-agent": "fansign-radar-bot" };
  const r = await fetch(`https://api.github.com/repos/${GH_REPO}/actions/workflows/collect.yml/runs?per_page=5`, { headers: h });
  // 토큰 만료가 2주 안이거나 이미 만료됐으면 하루 한 번(오전 9시대) 관리자에게 알림
  const exp = r.headers.get("github-authentication-token-expiration");
  const daysLeft = exp ? (Date.parse(exp.replace(" UTC", "Z").replace(" ", "T")) - Date.now()) / 86400000 : null;
  if (env.ADMIN_CHAT_ID && new Date().getUTCHours() === 0 && (r.status === 401 || (daysLeft !== null && daysLeft < 14))) {
    await say(env, env.ADMIN_CHAT_ID, r.status === 401
      ? "🔑 팬싸 레이더 예비 장치의 GitHub 토큰이 만료됐어요. 새 토큰을 만들어 Claude에게 넣어 달라고 해 주세요."
      : `🔑 팬싸 레이더 예비 장치의 GitHub 토큰이 ${Math.max(0, Math.floor(daysLeft))}일 뒤 만료돼요. 미리 새 토큰으로 바꿔 주세요.`);
  }
  if (!r.ok) return `목록 확인 실패 ${r.status}`;
  const runs = (await r.json()).workflow_runs || [];
  const recent = runs.some((x) => x.status !== "completed" || Date.now() - Date.parse(x.created_at) < 55 * 60000);
  if (recent && !force) return "최근 실행 있음";
  const d = await fetch(`https://api.github.com/repos/${GH_REPO}/actions/workflows/collect.yml/dispatches`, {
    method: "POST", headers: { ...h, "content-type": "application/json" }, body: JSON.stringify({ ref: "main" }),
  });
  return d.status === 204 ? "대신 깨움" : `깨우기 실패 ${d.status}`;
}

// 구독자 목록 백업 (관리자 텔레그램에 JSON 파일). 공개 저장소에는 두지 않는다.
// 되살리기: 파일의 subs를 D1에 다시 넣으면 됨 (CLAUDE.md 참고)
async function sendSubsBackup(env) {
  if (!env.ADMIN_CHAT_ID) return "관리자 없음";
  const { results } = await env.DB.prepare("SELECT * FROM subs").all();
  const day = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
  const body = JSON.stringify({ backup_at: new Date().toISOString(), count: results.length, subs: results }, null, 1);
  const form = new FormData();
  form.append("chat_id", String(env.ADMIN_CHAT_ID));
  form.append("caption", `🗂 팬싸 레이더 구독자 백업 ${day} · ${results.length}명\n(봇 저장소가 지워졌을 때 되살리는 용도예요. 다른 사람에게 보내지 마세요.)`);
  form.append("document", new Blob([body], { type: "application/json" }), `fansign_subs_${day}.json`);
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/sendDocument`, { method: "POST", body: form });
  return (await r.json()).ok ? `보냄 ${results.length}명` : "실패";
}

// ───────── 응모 마감 1시간 전 알림 (2026-12-12) ─────────
// 10분마다(cron */10) 공지 목록을 보고, 마감이 45~65분 남은 응모 중 공지를 관심 아티스트로 등록한 사람에게 보냄.
// GitHub 수집은 정시에 못 돌 때가 많아 1시간 전을 맞추기 어려움 → Cloudflare cron(정시)에서. /remind가 꺼져 있으면 안 보냄.
// 모든 공지 받기(/all)만 켠 사람에겐 보내지 않음(관심 아티스트만). 보낸 기록 = D1 sent1h(채팅|아티스트|판매처|마감, 3일 보관).
async function remindHour(env, force = false) {
  const data = await getJSON(EVENTS_URL + (force ? "?t=" + Date.now() : ""));
  if (!data) return "목록 못 읽음";
  const now = Date.now();
  const soon = (data.events || []).filter((e) => {
    if (e.status !== "open" || !e.apply_end) return false;
    const left = (new Date(e.apply_end).getTime() - now) / 60000;
    return left > 45 && left <= 65;
  });
  if (!soon.length) return "해당 없음";
  const { results: subs } = await env.DB.prepare("SELECT chat_id, artists, overseas, remind FROM subs").all();
  await env.DB.prepare("DELETE FROM sent1h WHERE at < ?").bind(now - 3 * 86400000).run();
  let sent = 0;
  for (const s of subs || []) {
    if (s.remind === 0) continue;
    const artists = JSON.parse(s.artists || "[]");
    if (!artists.length) continue;
    const mine = soon.filter((e) => (!e.overseas || s.overseas) && artists.some((f) => favMatch(`${e.artist} ${e.title}`, f)));
    const rows = [], keys = [], seen = new Set();
    for (const e of mine.sort((a, b) => a.apply_end.localeCompare(b.apply_end))) {
      const k = `${s.chat_id}|${e.artist}|${e.store}|${e.apply_end.slice(0, 16)}`;   // 같은 팬싸 공지 여러 개(1:1·릴레이 등)는 한 줄
      if (seen.has(k)) continue;
      seen.add(k);
      const r = await env.DB.prepare("INSERT OR IGNORE INTO sent1h (k, at) VALUES (?, ?)").bind(k, now).run();
      if (!r.meta.changes) continue;   // 이미 보냄
      keys.push(k);
      const ocr = e.schedule_src === "image" ? " · <i>이미지에서 읽은 시각이라 원문 확인</i>" : "";
      rows.push(`• <b>${esc(e.artist)}</b> (${esc(e.store)}) — <b>${hhmm(new Date(e.apply_end))} 마감</b>${e.event_date ? ` · 행사 ${e.event_date.slice(5).replace("-", "/")}` : ""} <a href="${esc(e.url)}">원문</a>${ocr}`);
    }
    if (!rows.length) continue;
    const res = await tg(env, "sendMessage", { chat_id: s.chat_id, parse_mode: "HTML", disable_web_page_preview: true,
      text: `⏰ <b>응모 마감 1시간 전</b>\n${rows.join("\n")}\n\n(/remind 로 마감·발표 알림 끄기)` });
    if (res && res.ok) sent++;
    else for (const k of keys) await env.DB.prepare("DELETE FROM sent1h WHERE k = ?").bind(k).run();   // 못 보냈으면 다음에 다시
  }
  return `대상 공지 ${soon.length}건 · 보냄 ${sent}명`;
}

export default {
  async scheduled(event, env, ctx) {
    if (event.cron === "*/10 * * * *") { ctx.waitUntil(remindHour(env).then((m) => console.log("1시간 전 알림:", m))); return; }
    ctx.waitUntil(backupDispatch(env).then((m) => console.log("예비 장치:", m)));
    // 매주 월요일 오전 9시 25분(한국) = 월요일 00:25 UTC → 구독자 목록 백업 파일을 관리자에게
    const t = new Date(event.scheduledTime);
    if (t.getUTCDay() === 1 && t.getUTCHours() === 0) ctx.waitUntil(sendSubsBackup(env).then((m) => console.log("구독자 백업:", m)));
  },
  async fetch(req, env) {
    const url = new URL(req.url);
    // 텔레그램 → 봇
    if (url.pathname === "/telegram" && req.method === "POST") {
      if (!env.WEBHOOK_SECRET || req.headers.get("x-telegram-bot-api-secret-token") !== env.WEBHOOK_SECRET) return new Response("forbidden", { status: 403 });
      const up = await req.json();
      try {
        if (up.message) await handleMessage(env, up.message);
        else if (up.callback_query) await handleCallback(env, up.callback_query);
      } catch (e) {
        console.log("error", e && e.stack);
      }
      return new Response("ok");
    }
    // 웹 → 관심 아티스트를 잠시 맡겨 두고 코드 받기 (t.me/봇?start=코드)
    if (url.pathname === "/link") {
      const cors = { "access-control-allow-origin": "*", "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": "content-type" };
      if (req.method === "OPTIONS") return new Response(null, { headers: cors });
      if (req.method !== "POST") return new Response("method", { status: 405, headers: cors });
      let artists = [];
      try { artists = (await req.json()).artists || []; } catch { /* 빈 값 */ }
      artists = [...new Set(artists.map((a) => String(a).trim().replace(/\s+/g, " ")).filter((a) => a && a.length <= 40))].slice(0, MAX_ARTISTS);
      if (!artists.length) return new Response(JSON.stringify({ error: "empty" }), { status: 400, headers: { ...cors, "content-type": "application/json" } });
      const abc = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
      const rnd = crypto.getRandomValues(new Uint8Array(10));
      const code = [...rnd].map((b) => abc[b % abc.length]).join("");
      await env.DB.batch([
        env.DB.prepare("DELETE FROM links WHERE expires < ?").bind(Date.now()),
        env.DB.prepare("INSERT INTO links (code, artists, expires) VALUES (?, ?, ?)").bind(code, JSON.stringify(artists), Date.now() + 30 * 86400000),
      ]);
      return new Response(JSON.stringify({ code }), { headers: { ...cors, "content-type": "application/json" } });
    }
    // 관리용: 예비 장치를 지금 한 번 시험 (실제로 수집을 깨움)
    if (url.pathname === "/backup-test" && req.method === "POST") {
      if (!keyOk(req, env)) return new Response("forbidden", { status: 403 });
      return json({ result: await backupDispatch(env, true) });
    }
    if (url.pathname === "/remind-test" && req.method === "POST") {   // 관리용: 1시간 전 알림을 지금 한 번 (보낸 기록이 있으면 다시 안 보냄)
      if (!keyOk(req, env)) return new Response("forbidden", { status: 403 });
      return json({ result: await remindHour(env, true) });
    }
    if (url.pathname === "/subs-backup-test" && req.method === "POST") {
      if (!keyOk(req, env)) return new Response("forbidden", { status: 403 });
      return json({ result: await sendSubsBackup(env) });
    }
    // 수집 서버 → 구독 목록
    // 에버라인 대신 받기: 에버라인이 GitHub 서버(미국 MS 클라우드) IP를 막아서, 수집 서버가 이 워커를 거쳐 받는다.
    // 메이크스타 API도 2026-12-20부터 GitHub 서버 IP에 403 → 같은 길로 받는다.
    // 비밀 키 필수, 에버라인·메이크스타 주소만 허용.
    if (url.pathname === "/fetch") {
      if (!keyOk(req, env)) return new Response("forbidden", { status: 403 });
      let target;
      try { target = new URL(url.searchParams.get("url") || ""); } catch { return new Response("bad url", { status: 400 }); }
      if (target.protocol !== "https:" || !/(^|\.)(everlineshop|makestar)\.com$/.test(target.hostname)) return new Response("host not allowed", { status: 403 });
      // 에버라인이 응답을 안 주면 무한정 기다리지 않게 25초에서 끊음 (2026-12-01 ReadTimeout 연속)
      const colo = (req.cf && req.cf.colo) || "";
      const t0 = Date.now();
      let r;
      try {
        r = await fetch(target.toString(), { signal: AbortSignal.timeout(25000), headers: {
          "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
          "accept-language": "ko-KR,ko;q=0.9", accept: req.headers.get("accept") || "text/html,*/*" } });
      } catch (e) {
        return new Response(`upstream timeout/error (${colo}, ${Date.now() - t0}ms): ${e}`, { status: 504, headers: { "x-colo": colo } });
      }
      return new Response(r.body, { status: r.status, headers: { "content-type": r.headers.get("content-type") || "application/octet-stream", "x-upstream-status": String(r.status), "x-colo": colo, "x-upstream-ms": String(Date.now() - t0) } });
    }
    if (url.pathname === "/subscribers") {
      if (!keyOk(req, env)) return new Response("forbidden", { status: 403 });
      return json({ subscribers: await allSubscribers(env), admin: env.ADMIN_CHAT_ID || null });
    }
    // 수집 서버 → 봇을 차단했거나 탈퇴한 사람 지우기
    if (url.pathname === "/unsubscribe" && req.method === "POST") {
      if (!keyOk(req, env)) return new Response("forbidden", { status: 403 });
      const ids = ((await req.json()).chat_ids || []).map(String).slice(0, 500);
      if (ids.length) await env.DB.batch(ids.map((id) => env.DB.prepare("DELETE FROM subs WHERE chat_id = ?").bind(id)));
      return json({ removed: ids.length });
    }
    // 처음 한 번: 텔레그램에 이 워커 주소 등록 + 명령 목록 설정
    if (url.pathname === "/setup" && req.method === "POST") {
      if (!keyOk(req, env)) return new Response("forbidden", { status: 403 });
      const hook = await tg(env, "setWebhook", {
        url: `${url.origin}/telegram`, secret_token: env.WEBHOOK_SECRET,
        allowed_updates: ["message", "callback_query"],
      });
      const cmds = await tg(env, "setMyCommands", {
        commands: [
          { command: "add", description: "아티스트 추가 (예: /add 아이브)" },
          { command: "list", description: "내 알림 목록" },
          { command: "del", description: "아티스트 빼기" },
          { command: "today", description: "오늘 마감·발표하는 내 아티스트" },
          { command: "now", description: "지금 응모 중인 아티스트" },
          { command: "all", description: "모든 새 공지 받기 켜기/끄기" },
          { command: "overseas", description: "해외 팬싸 받기 켜기/끄기" },
          { command: "remind", description: "응모 마감·발표 알림 켜기/끄기" },
          { command: "help", description: "사용법" },
          { command: "stop", description: "알림 그만 받기" },
        ],
      });
      await tg(env, "setMyDescription", { description:
        "📡 팬싸 레이더\n음반 판매처 20곳의 팬사인회(대면·영상통화) 새 공지를, 원하는 아티스트만 골라 바로 알려 드려요.\n🌐 fansign-radar.pages.dev\n\n시작을 누르고 /add 아이브 처럼 아티스트를 등록해 보세요." })
      await tg(env, "setMyShortDescription", { short_description: "음반 판매처 20곳의 팬싸(대면·영상통화) 새 공지를 원하는 아티스트만 골라 알려 드려요." })
      const me = await tg(env, "getMe", {});
      return json({ webhook: hook, commands: cmds.ok, bot: me.result && me.result.username });
    }
    return new Response("팬싸 레이더 봇", { status: 200 });
  },
};
