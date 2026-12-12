"""판매처 X(트위터) 계정에서 응모 기간 읽기 — FxTwitter 공개 API 사용 (로그인·계정 불필요).

점프업이엔티처럼 응모 기간을 사이트가 아닌 X에만 올리는 곳을 위해 쓴다.
트윗을 아티스트 이름 + 행사 날짜로 공지와 짝지어 응모 기간·당첨 발표를 채운다.
"""
from __future__ import annotations

import json
import os
import re
import time
from datetime import date, datetime

import requests

from .common import ROOT
from .ocr import SINGLE, _mk, normalize

# fxtwitter 장애 대응 (2026-12-12 — fancam\\[MD]\\[261212] X 확인 실패 원인 보고서.html):
#  ① 기본 타임라인이 12/10 21:52 UTC부터 500 (FxEmbed 이슈 #2850) → ?with_replies=1
#  ② 아이디 → 계정 조회가 몰아서 404 → 계정 번호 id:<번호> 로 (조회 건너뜀)
API = "https://api.fxtwitter.com/2/profile/{handle}/statuses"
X_IDS = {"JumpUp_ent": "1385429863482281988", "dearmymuse_forU": "1333633313391529987", "1stmusicx": "1701868337519886336", "fromm_store": "1286204242265432065"}
CACHE = os.path.join(ROOT, "data", "x_cache.json")
CACHE_TTL = 50 * 60      # 50분 (매시 수집 때 한 번씩만 새로 받기)
PAGES = 3                # 한 번에 최근 약 60개 트윗

# 판매처 → X 계정
X_ACCOUNTS = {"점프업이엔티": "JumpUp_ent", "디어마이뮤즈": "dearmymuse_forU", "퍼스트뮤직": "1stmusicx"}

HEADERS = {"User-Agent": "Mozilla/5.0 (compatible; fansign-radar/1.0; personal use)"}


# 유료 예비 경로 + 못 읽음 알림 (사용자 2026-12-12 — 점프업은 응모 기간을 X에만 올려서 X가 막히면 응모를 놓침)
#  fxtwitter가 그 계정에서 2번 연속 실패 → 공식 X API(since_id 이후만, 받은 글 $0.005/개, 레이더 월 $0.5 — 아카이브 Worker $4.5와 합쳐 $5)
#  3시간 넘게 못 읽으면 관리자 알림 → 안 풀리면 12시간마다 → 풀리면 한 번 · 예비 경로로 넘어가거나 끌 때도 한 번
#  쓴 돈 = x_cache.json "_paid" → 비비지 아카이브 PC(live_pull)가 공식 API 장부에 옮김
PAID_CAP = 0.5
PAID_PER = 0.005
DOWN_H = 3


def _admin(msg: str):
    try:
        from .telegram import send_admin
        send_admin(msg)
    except Exception:
        pass


def _paid(handle: str, hit: dict | None, cache: dict) -> list[dict] | None:
    tok, uid = os.environ.get("X_API_BEARER", ""), X_IDS.get(handle)
    if not (tok and uid and hit and hit.get("tweets")):
        return None
    P = cache.setdefault("_paid", {"log": []})
    month = datetime.utcnow().strftime("%Y-%m")
    if sum(e["usd"] for e in P["log"] if e["d"].startswith(month)) >= PAID_CAP - 0.01:
        if P.get("stop") != month:
            P["stop"] = month
            _admin(f"⚠ 판매처 X 예비 경로 멈춤 · 이번 달 상한 ${PAID_CAP} 다 씀 (@{handle})")
        return None
    since = max(int(t["id"]) for t in hit["tweets"])
    new, got, nxt = [], 0, None
    for _ in range(3):
        params = {"since_id": since, "max_results": 100, "exclude": "retweets", "tweet.fields": "created_at,in_reply_to_user_id,note_tweet,entities"}
        if nxt:
            params["pagination_token"] = nxt
        r = requests.get(f"https://api.x.com/2/users/{uid}/tweets", params=params, headers={"Authorization": f"Bearer {tok}"}, timeout=30)
        if r.status_code != 200:
            return None
        j = r.json()
        data = j.get("data") or []
        got += len(data)
        for t in data:
            if t.get("in_reply_to_user_id") and str(t["in_reply_to_user_id"]) != uid:
                continue   # 남에게 단 답글 ✗
            ts = int(datetime.fromisoformat(t["created_at"].replace("Z", "+00:00")).timestamp())
            text = (t.get("note_tweet") or {}).get("text") or t.get("text") or ""
            for u in ((t.get("note_tweet") or {}).get("entities") or t.get("entities") or {}).get("urls") or []:
                if u.get("url") and u.get("expanded_url"):
                    text = text.replace(u["url"], u["expanded_url"])   # t.co → 원래 주소 (fxtwitter 본문과 같게)
            new.append({"id": str(t["id"]), "url": f"https://x.com/{handle}/status/{t['id']}",
                        "text": text, "ts": ts})
        nxt = (j.get("meta") or {}).get("next_token")
        if not nxt:
            break
    if got:
        cut = datetime.utcfromtimestamp(time.time() - 40 * 86400).strftime("%Y-%m-%d")
        P["log"] = [e for e in P["log"] if e["d"] >= cut] + [{"k": f"radar-{int(time.time())}-{handle}", "d": datetime.utcnow().strftime("%Y-%m-%d"),
                                                               "usd": round(got * PAID_PER, 3), "posts": got, "acct": handle}]
    have = {t["id"] for t in new}
    return sorted(new, key=lambda t: -int(t["id"])) + [t for t in hit["tweets"] if t["id"] not in have]


def msg_paid(handle):
    return f"⚠ 판매처 X @{handle}: fxtwitter가 안 돼서 예비 경로(공식 X API)로 읽는 중이에요 · 글당 ${PAID_PER} · 레이더 월 상한 ${PAID_CAP}"


def msg_down(handle, ok, fail, first=True):
    return (f"⚠ 판매처 X @{handle} {'못 읽고 있어요' if first else '아직 못 읽어요'} · 마지막 성공 "
            f"{datetime.fromtimestamp(ok).strftime('%m-%d %H:%M')} · 연속 실패 {fail}번\n"
            f"그동안 이 판매처 응모 기간은 지난 결과로 보여요 → Claude에게 「팬싸 레이더 X 알림 왔어」")


def msg_up(handle):
    return f"✅ 판매처 X @{handle} 다시 읽혀요 (응모 기간 다시 채워져요)"


def msg_up_paid(handle):
    return f"✅ 판매처 X @{handle} fxtwitter로 다시 읽혀요 · 예비 경로 끔"


def test_alerts():
    """수동 실행 「테스트 알림」 때 X 알림 4종도 실제 문구로 (2026-12-12)"""
    from .telegram import send_admin
    h = "JumpUp_ent"
    return [send_admin("🧪 (시험) " + m) for m in (msg_paid(h), msg_down(h, time.time() - 4 * 3600, 3), msg_up_paid(h), msg_up(h))]


def fetch_tweets(handle: str) -> list[dict]:
    try:
        with open(CACHE, encoding="utf-8") as f:
            cache = json.load(f)
    except (OSError, ValueError):
        cache = {}
    hit = cache.get(handle)
    if hit and time.time() - hit.get("_t", 0) < CACHE_TTL:
        return hit["tweets"]
    tweets, cursor = [], None
    paths = ([f"id:{X_IDS[handle]}"] if handle in X_IDS else []) + [handle]
    for _ in range(PAGES):
        r = None
        for path in paths:
            for _try in range(2):
                params = {"with_replies": "1", **({"cursor": cursor} if cursor else {})}
                try:
                    r = requests.get(API.format(handle=path), params=params, headers=HEADERS, timeout=20)
                except requests.RequestException:
                    r = None
                if r is not None and r.status_code == 200:
                    break
                time.sleep(2)
            if r is not None and r.status_code == 200:
                break
        if r is None or r.status_code != 200:
            break
        d = r.json()
        for t in d.get("results") or []:
            rt = t.get("replying_to") or {}
            if rt and str(rt.get("screen_name") or "").lower() != handle.lower():
                continue   # with_replies 라서 남에게 단 답글은 뺌 (기존 타임라인과 같게)
            tweets.append({"id": t.get("id"), "url": t.get("url"), "text": t.get("text") or "",
                           "ts": t.get("created_timestamp")})
        cursor = (d.get("cursor") or {}).get("bottom")
        if not cursor:
            break
        time.sleep(1.0)
    now = time.time()
    st = cache.setdefault("_st", {}).setdefault(handle, {})
    st.setdefault("ok", (hit or {}).get("_t", now))
    if tweets:
        st["fail"], st["ok"] = 0, now
        if st.pop("paid", None):
            _admin(msg_up_paid(handle))
        if st.pop("alert", None):
            _admin(msg_up(handle))
    else:
        st["fail"] = st.get("fail", 0) + 1
        if st["fail"] >= 2:
            try:
                res = _paid(handle, hit, cache)
            except Exception:
                res = None
            if res is not None:
                tweets, st["ok"] = res, now
                if not st.get("paid"):
                    st["paid"] = True
                    _admin(msg_paid(handle))
        if not tweets and now - st["ok"] > DOWN_H * 3600 and now - st.get("alert", 0) > 12 * 3600:
            first = "alert" not in st
            st["alert"] = now
            _admin(msg_down(handle, st['ok'], st['fail'], first))
    if tweets:
        cache[handle] = {"_t": now, "tweets": tweets}
    os.makedirs(os.path.dirname(CACHE), exist_ok=True)
    with open(CACHE, "w", encoding="utf-8") as f:
        json.dump(cache, f, ensure_ascii=False)
    if not tweets and hit:
        return hit["tweets"]   # 실패하면 지난 결과라도
    return tweets


def _first_dt(seg: str, end=False):
    for m in SINGLE.finditer(seg):
        dt = _mk(m.groups(), end=end)
        if dt:
            return dt
    return None


def parse_tweet(text: str) -> dict:
    """'이벤트 일시 : 11/29 (일) 13:00', '응모 기간 : ~11/26 (목) 23:59', '판매 기간 : 11/20 ~ 11/22' 등."""
    t = normalize(text)
    out: dict = {}
    m = re.search(r"(?:이벤트|사인회|행사)\s*(?:일시|일정)\s*[:：]?|진행\s*(?:일시|일정)?\s*[:：]", t)
    if m:
        dt = _first_dt(t[m.end(): m.end() + 40])
        if dt:
            out["event_date"] = dt.date()
    m = re.search(r"(?:응모|판매|구매)\s*(?:기간|일정)\s*[:：]?|응모\s*[:：]", t)
    if m:
        seg = t[m.end(): m.end() + 90].split("\n")[0]
        if re.match(r"\s*~", seg):                      # '~11/26 23:59' → 마감만
            out["apply_end"] = _first_dt(seg, end=True)
        else:
            parts = re.split(r"~|-(?=\s*\d)", seg, maxsplit=1)
            if len(parts) == 2:
                out["apply_start"] = _first_dt(parts[0])
                out["apply_end"] = _first_dt(parts[1], end=True)
            else:
                out["apply_end"] = _first_dt(seg, end=True)
    m = re.search(r"당첨\s*자?\s*발표\s*[:：]?", t)
    if m:
        w = _first_dt(t[m.end(): m.end() + 40])
        if w:
            out["winner"] = w
    return {k: v for k, v in out.items() if v}


def _key(s: str) -> str:
    return re.sub(r"[^0-9a-z가-힣]", "", (s or "").lower())


def _names(artist: str) -> list[str]:
    """'idntt (아이덴티티)' → ['idntt', '아이덴티티']"""
    m = re.match(r"^(.+?)\s*\(([^()]+)\)$", artist or "")
    parts = [m.group(1), m.group(2)] if m else [artist]
    return [k for k in (_key(p) for p in parts) if len(k) >= 2]


def tweet_title(text: str) -> str:
    """트윗 첫 문단(빈 줄 전까지, 최대 3줄)에서 해시태그 기호·이모지를 뺀 제목."""
    lines = []
    for ln in text.splitlines():
        if not ln.strip():
            if lines:
                break
            continue
        lines.append(ln)
        if len(lines) == 3:
            break
    line = " ".join(lines).replace("#", " ").replace("_", " ")
    line = re.sub(r"[^\w\s\[\]()<>&:'’‘.,/!+\-]", " ", line)
    return " ".join(line.split())


def apply_x(events: list[dict]) -> tuple[int, list[tuple[str, dict]]]:
    """X 계정이 있는 판매처 공지에 트윗의 응모 기간을 채운다.

    돌려주는 값: (채운 공지 수, 사이트 목록엔 없고 X에만 있는 팬싸 공지 [(판매처, 원자료)])
    """
    filled, extra = 0, []
    for store, handle in X_ACCOUNTS.items():
        try:
            tweets = fetch_tweets(handle)
        except Exception:  # noqa: BLE001
            continue
        parsed = [(t, parse_tweet(t["text"])) for t in tweets]
        parsed = [(t, p) for t, p in parsed if p.get("apply_end")]
        store_evs = [e for e in events if e["store"] == store]
        # 사이트 공지와 짝이 안 되는 팬싸 트윗 → 따로 공지로 (같은 행사 알림 트윗은 하나만)
        seen_keys = set()
        for t, p in parsed:
            if not p.get("event_date"):
                continue
            title = tweet_title(t["text"])
            tk = _key(t["text"])
            matched = any(p["event_date"] == e.get("event_date") and any(n in tk for n in _names(e.get("artist", "")))
                          for e in store_evs)
            k = (_key(re.sub(r"D-?DAY|마감|응모", "", title)), p["event_date"])
            if matched or k in seen_keys:
                continue
            seen_keys.add(k)
            extra.append((store, {"title": title, "url": t["url"], "row": t["text"], "event_date": p["event_date"],
                                  "start": p.get("apply_start"), "end": p["apply_end"], "winner": p.get("winner"),
                                  "no_detail": True, "x_text": t["text"]}))
        evs = [e for e in store_evs if not e.get("apply_end")]
        for ev in evs:
            names = _names(ev.get("artist", "")) + _names(ev.get("artist_raw", ""))
            evd = ev.get("event_date") if isinstance(ev.get("event_date"), date) else None
            best = None
            for t, p in parsed:          # 트윗은 최신순
                tk = _key(t["text"])
                if not any(n in tk for n in names):
                    continue
                if evd and p.get("event_date") and p["event_date"] != evd:
                    continue
                best = (t, p)
                break
            if not best:
                continue
            t, p = best
            ev["apply_end"] = p["apply_end"]
            ev["apply_start"] = p.get("apply_start")
            if p.get("winner") and not ev.get("winner"):
                ev["winner"] = p["winner"]
            if not evd and p.get("event_date"):
                ev["event_date"] = p["event_date"]
            ev["schedule_src"] = "x"
            ev["schedule_url"] = t["url"]
            filled += 1
    return filled, extra
