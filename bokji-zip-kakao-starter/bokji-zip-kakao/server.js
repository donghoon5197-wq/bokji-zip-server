import express from "express";
import dotenv from "dotenv";
import cron from "node-cron";
import Database from "better-sqlite3";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

dotenv.config();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

const PORT = Number(process.env.PORT || 3000);
// data 폴더가 없으면 먼저 만들어 줍니다. (Git은 빈 폴더를 올리지 않기 때문)
const dataDir = path.join(__dirname, "data");
fs.mkdirSync(dataDir, { recursive: true });
const db = new Database(path.join(dataDir, "bokji.zip.db"));
db.pragma("journal_mode = WAL");
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  kakao_user_id TEXT PRIMARY KEY,
  age INTEGER, region TEXT, income INTEGER, household INTEGER, job TEXT,
  phone TEXT, notify_consent INTEGER DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  policy_id TEXT, policy_name TEXT NOT NULL, agency TEXT, description TEXT,
  start_date TEXT, end_date TEXT, announce_date TEXT, official_url TEXT,
  source TEXT DEFAULT '관리자 등록', verified INTEGER DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS favorites (
  kakao_user_id TEXT NOT NULL, schedule_id INTEGER NOT NULL,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (kakao_user_id, schedule_id)
);
CREATE TABLE IF NOT EXISTS notification_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, kakao_user_id TEXT, schedule_id INTEGER,
  notice_type TEXT, sent_at TEXT DEFAULT CURRENT_TIMESTAMP, result TEXT
);
`);

const clean = v => String(v ?? "").trim();
const today = () => new Date().toISOString().slice(0, 10);
const adminOnly = (req, res, next) => {
  if (!process.env.ADMIN_TOKEN || req.headers["x-admin-token"] !== process.env.ADMIN_TOKEN) {
    return res.status(401).json({ error: "관리자 인증이 필요합니다." });
  }
  next();
};

function kakaoReply(text, quickReplies = []) {
  const response = {
    version: "2.0",
    template: { outputs: [{ simpleText: { text } }] }
  };
  if (quickReplies.length) {
    response.template.quickReplies = quickReplies.slice(0, 10).map(x => ({
      label: x.label.slice(0, 14), action: "message", messageText: x.value
    }));
  }
  return response;
}
const qr = (label, value = label) => ({ label, value });

async function fetchJson(url) {
  const r = await fetch(url, { headers: { Accept: "application/json, application/xml, text/xml" } });
  const body = await r.text();
  if (!r.ok) throw new Error(`API HTTP ${r.status}: ${body.slice(0, 180)}`);
  return body;
}
function apiUrl(base, params) {
  const u = new URL(base);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") u.searchParams.set(k, String(v));
  return u.toString();
}
function xmlItems(xml, itemTag) {
  const blocks = [...xml.matchAll(new RegExp(`<${itemTag}>([\\s\\S]*?)</${itemTag}>`, "g"))].map(m => m[1]);
  return blocks.map(block => {
    const o = {};
    for (const m of block.matchAll(/<([A-Za-z0-9_]+)>([\s\S]*?)<\/\1>/g)) {
      o[m[1]] = m[2].replace(/<!\[CDATA\[|\]\]>/g, "").replace(/<[^>]+>/g, "").trim();
    }
    return o;
  });
}
function govUrl(pathname, params) {
  if (!process.env.GOV24_SERVICE_KEY) throw new Error("GOV24_SERVICE_KEY가 설정되지 않았습니다.");
  return apiUrl(`https://api.odcloud.kr/api/gov24/v3/${pathname}`, {
    serviceKey: process.env.GOV24_SERVICE_KEY, returnType: "JSON", ...params
  });
}
function welfareUrl(pathname, params) {
  if (!process.env.WELFARE_SERVICE_KEY) throw new Error("WELFARE_SERVICE_KEY가 설정되지 않았습니다.");
  return apiUrl(`https://apis.data.go.kr/B554287/NationalWelfareInformationsV001/${pathname}`, {
    serviceKey: process.env.WELFARE_SERVICE_KEY, ...params
  });
}

// 기존 index.html에서 사용하던 정부24/복지로 데이터 출처를 서버에서 호출합니다.
// 기존 프런트엔드의 조건 판정 로직 전체를 복제한 것은 아니며, 챗봇 검색 결과는 참고용입니다.
async function searchPolicies(keyword = "") {
  const q = clean(keyword).toLowerCase();
  const results = [];
  const errors = [];

  try {
    const raw = await fetchJson(govUrl("serviceList", { page: 1, perPage: 1000 }));
    const data = JSON.parse(raw);
    for (const p of (data.data || [])) {
      const name = clean(p["서비스명"]);
      const desc = clean(p["서비스목적요약"] || p["지원내용"]);
      const agency = clean(p["소관기관명"]);
      if (!name || (q && !`${name} ${desc} ${agency}`.toLowerCase().includes(q))) continue;
      results.push({
        name, description: desc.slice(0, 170), agency, source: "정부24",
        url: p["상세조회URL"] || p["온라인신청사이트URL"] || "https://www.gov.kr/"
      });
    }
  } catch (e) { errors.push(`정부24: ${e.message}`); }

  try {
    const raw = await fetchJson(welfareUrl("NationalWelfarelistV001", {
      callTp: "L", pageNo: 1, numOfRows: 500, srchKeyCode: "003"
    }));
    const items = xmlItems(raw, "servList");
    for (const p of items) {
      const name = clean(p.servNm);
      const desc = clean(p.servDgst);
      const agency = clean(p.jurMnofNm || p.jurOrgNm);
      if (!name || (q && !`${name} ${desc} ${agency} ${p.intrsThemaArray || ""}`.toLowerCase().includes(q))) continue;
      results.push({
        name, description: desc.slice(0, 170), agency, source: "복지로",
        url: p.servDtlLink || "https://www.bokjiro.go.kr/"
      });
    }
  } catch (e) { errors.push(`복지로: ${e.message}`); }

  const seen = new Set();
  const unique = results.filter(p => {
    const k = p.name.replace(/\s/g, "");
    if (seen.has(k)) return false;
    seen.add(k); return true;
  });
  return { items: unique.slice(0, 8), errors };
}

function getUser(id) {
  return db.prepare("SELECT * FROM users WHERE kakao_user_id=?").get(id);
}
function upsertUser(id, fields) {
  const old = getUser(id) || {};
  const v = { ...old, ...fields };
  db.prepare(`INSERT INTO users (kakao_user_id,age,region,income,household,job,phone,notify_consent,updated_at)
    VALUES (@kakao_user_id,@age,@region,@income,@household,@job,@phone,@notify_consent,CURRENT_TIMESTAMP)
    ON CONFLICT(kakao_user_id) DO UPDATE SET age=excluded.age,region=excluded.region,income=excluded.income,
    household=excluded.household,job=excluded.job,phone=excluded.phone,notify_consent=excluded.notify_consent,
    updated_at=CURRENT_TIMESTAMP`).run({
      kakao_user_id: id, age: v.age ?? null, region: v.region ?? null, income: v.income ?? null,
      household: v.household ?? null, job: v.job ?? null, phone: v.phone ?? null,
      notify_consent: v.notify_consent ?? 0
    });
  return getUser(id);
}
function formatPolicy(p, i) {
  return `${i + 1}. ${p.name}\n${p.description || "상세 내용은 공식 사이트에서 확인해 주세요."}\n소관: ${p.agency || "기관 정보 확인 필요"} · 출처: ${p.source}\n${p.url}`;
}

app.get("/health", (_req, res) => res.json({ ok: true, service: "bokji.zip-kakao" }));

// 카카오 오픈빌더 스킬 엔드포인트
app.post("/kakao/skill", async (req, res) => {
  try {
    const userId = clean(req.body?.userRequest?.user?.id);
    const utterance = clean(req.body?.userRequest?.utterance);
    if (!userId) return res.json(kakaoReply("사용자 정보를 확인할 수 없습니다. 채널 관리자에게 문의해 주세요."));
    const msg = utterance.replace(/\s+/g, " ").trim();
    const user = getUser(userId);

    if (/^(처음|처음으로|메뉴|도움말|시작)$/.test(msg)) {
      return res.json(kakaoReply("안녕하세요! 복지.zip입니다.\n원하는 서비스를 선택해 주세요.", [
        qr("맞춤 정책 찾기", "맞춤 정책 찾기"), qr("정책 일정표", "정책 일정표"),
        qr("관심 정책", "관심 정책"), qr("내 정보 설정", "내 정보 설정")
      ]));
    }
    if (/맞춤 정책|정책 검색|정책 찾아/.test(msg)) {
      return res.json(kakaoReply("정책 검색을 위해 나이를 숫자로 입력해 주세요. (예: 24)", [qr("메뉴", "메뉴")]));
    }
    if (/^\d{1,3}$/.test(msg) && Number(msg) <= 110) {
      upsertUser(userId, { age: Number(msg), region: user?.region, income: user?.income, household: user?.household, job: user?.job, phone: user?.phone, notify_consent: user?.notify_consent });
      return res.json(kakaoReply("거주 지역을 선택해 주세요.", ["서울","부산","대구","인천","광주","대전","울산","세종","경기","강원","충북","충남","전북","전남","경북","경남","제주"].map(x => qr(x))));
    }
    if (["서울","부산","대구","인천","광주","대전","울산","세종","경기","강원","충북","충남","전북","전남","경북","경남","제주"].includes(msg)) {
      upsertUser(userId, { age: user?.age, region: msg, income: user?.income, household: user?.household, job: user?.job, phone: user?.phone, notify_consent: user?.notify_consent });
      return res.json(kakaoReply("직업 상태를 선택해 주세요.", ["학생","취업준비생","직장인","자영업","창업 준비","실업·구직 중","육아·가사","은퇴","무직·기타"].map(x => qr(x))));
    }
    const jobMap = { "학생":"학생", "취업준비생":"취업준비", "직장인":"근로", "자영업":"자영업", "창업 준비":"창업", "실업·구직 중":"실업", "육아·가사":"육아", "은퇴":"은퇴", "무직·기타":"무직" };
    if (jobMap[msg]) {
      upsertUser(userId, { age: user?.age, region: user?.region, income: user?.income, household: user?.household, job: jobMap[msg], phone: user?.phone, notify_consent: user?.notify_consent });
      return res.json(kakaoReply("기본 정보가 저장되었습니다. 정책 검색에 사용할 키워드를 입력하거나 전체 정책을 보려면 '전체'라고 입력해 주세요.", [qr("전체"), qr("주거"), qr("취업"), qr("교육"), qr("생활지원")]));
    }
    if (msg === "정책 일정표" || /일정표|신청 일정|마감 일정/.test(msg)) {
      const rows = db.prepare(`SELECT s.* FROM schedules s JOIN favorites f ON f.schedule_id=s.id
        WHERE f.kakao_user_id=? ORDER BY s.start_date IS NULL, s.start_date LIMIT 8`).all(userId);
      const list = rows.length ? rows.map(s => `• ${s.policy_name}\n  신청: ${s.start_date || "미확인"} ~ ${s.end_date || "미확인"}`).join("\n") :
        db.prepare("SELECT * FROM schedules ORDER BY start_date LIMIT 8").all()
          .map(s => `• ${s.policy_name}\n  신청: ${s.start_date || "미확인"} ~ ${s.end_date || "미확인"}`).join("\n");
      return res.json(kakaoReply(list ? `등록된 정책 일정입니다.\n\n${list}\n\n※ 일정은 공식 공고 확인이 필요합니다.` : "아직 등록된 정책 일정이 없습니다. 관리자가 공식 공고를 확인해 일정을 등록하면 안내해 드립니다.", [qr("관심 정책", "관심 정책"), qr("메뉴", "메뉴")]));
    }
    if (msg === "관심 정책" || msg === "관심정책") {
      const rows = db.prepare(`SELECT s.* FROM schedules s JOIN favorites f ON f.schedule_id=s.id WHERE f.kakao_user_id=?`).all(userId);
      return res.json(kakaoReply(rows.length ? rows.map(s => `• ${s.policy_name} (일정 ${s.start_date || "미확인"}~${s.end_date || "미확인"})`).join("\n") : "저장한 관심 정책이 없습니다. 홈페이지 또는 관리자 등록 기능에서 정책을 추가해 주세요.", [qr("정책 일정표"), qr("메뉴")]));
    }
    if (msg === "내 정보 설정") {
      return res.json(kakaoReply(`저장된 정보\n나이: ${user?.age ?? "미입력"}세\n지역: ${user?.region ?? "미입력"}\n직업: ${user?.job ?? "미입력"}\n\n'맞춤 정책 찾기'를 선택해 정보를 다시 입력할 수 있습니다.`, [qr("맞춤 정책 찾기"), qr("메뉴")]));
    }
    const { items, errors } = await searchPolicies(msg === "전체" ? "" : msg);
    if (!items.length) {
      const detail = errors.length ? `\n\nAPI 연결 확인: ${errors.join(" / ")}` : "";
      return res.json(kakaoReply(`검색 결과가 없거나 정책 데이터를 불러오지 못했습니다.${detail}`, [qr("주거"), qr("취업"), qr("교육"), qr("메뉴")]));
    }
    return res.json(kakaoReply(`복지.zip 정책 검색 결과 (${items.length}건)\n\n${items.map(formatPolicy).join("\n\n")}\n\n※ 현재 결과는 키워드 검색이며, 최종 신청 자격은 각 공식 공고에서 확인해 주세요.`, [qr("정책 일정표"), qr("메뉴")]));
  } catch (e) {
    console.error(e);
    res.json(kakaoReply("일시적인 오류가 발생했습니다. 잠시 후 다시 시도해 주세요."));
  }
});

// 정책 일정 관리 API: 관리자 화면에서 등록한 날짜만 알림 대상으로 사용합니다.
app.get("/api/schedules", (_req, res) => {
  res.json(db.prepare("SELECT * FROM schedules ORDER BY start_date IS NULL, start_date").all());
});
app.post("/api/admin/schedules", adminOnly, (req, res) => {
  const { policy_id, policy_name, agency, description, start_date, end_date, announce_date, official_url, source, verified } = req.body || {};
  if (!clean(policy_name)) return res.status(400).json({ error: "policy_name은 필수입니다." });
  const result = db.prepare(`INSERT INTO schedules
    (policy_id,policy_name,agency,description,start_date,end_date,announce_date,official_url,source,verified)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
      clean(policy_id), clean(policy_name), clean(agency), clean(description),
      clean(start_date) || null, clean(end_date) || null, clean(announce_date) || null,
      clean(official_url), clean(source) || "관리자 등록", verified ? 1 : 0
    );
  res.json({ ok: true, id: result.lastInsertRowid });
});
app.delete("/api/admin/schedules/:id", adminOnly, (req, res) => {
  db.prepare("DELETE FROM schedules WHERE id=?").run(Number(req.params.id));
  res.json({ ok: true });
});
app.post("/api/favorites", (req, res) => {
  const { kakao_user_id, schedule_id } = req.body || {};
  if (!kakao_user_id || !schedule_id) return res.status(400).json({ error: "kakao_user_id와 schedule_id가 필요합니다." });
  db.prepare("INSERT OR IGNORE INTO favorites(kakao_user_id,schedule_id) VALUES (?,?)").run(kakao_user_id, schedule_id);
  res.json({ ok: true });
});
app.post("/api/notification-consent", (req, res) => {
  const { kakao_user_id, phone, consent } = req.body || {};
  if (!kakao_user_id || !phone || consent !== true) return res.status(400).json({ error: "사용자 ID, 전화번호, 명시적 동의가 필요합니다." });
  upsertUser(kakao_user_id, { ...getUser(kakao_user_id), phone: clean(phone), notify_consent: 1 });
  res.json({ ok: true, message: "알림 수신 동의가 저장되었습니다." });
});

async function sendBizMessage(user, schedule, noticeType) {
  // 발송사별 API 규격이 달라 이 함수는 공통 어댑터 형태입니다.
  // 실제 운영 전 계약한 발송사의 인증/요청 필드/템플릿 변수에 맞춰 수정해야 합니다.
  if (!process.env.BIZMSG_API_URL || !process.env.BIZMSG_API_TOKEN || !process.env.BIZMSG_TEMPLATE_CODE) {
    console.log("[알림 미발송: 발송사 설정 필요]", user.kakao_user_id, schedule.policy_name, noticeType);
    return { sent: false, result: "BIZMSG 미설정 - 개발 모드 로그 기록" };
  }
  const payload = {
    to: user.phone,
    senderKey: process.env.BIZMSG_SENDER_KEY,
    templateCode: process.env.BIZMSG_TEMPLATE_CODE,
    variables: {
      "#{정책명}": schedule.policy_name,
      "#{신청시작일}": schedule.start_date || "미확인",
      "#{신청마감일}": schedule.end_date || "미확인",
      "#{안내구분}": noticeType === "start" ? "신청 시작 안내" : "신청 마감 임박 안내",
      "#{공식URL}": schedule.official_url || "https://www.gov.kr/"
    }
  };
  const r = await fetch(process.env.BIZMSG_API_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.BIZMSG_API_TOKEN}` },
    body: JSON.stringify(payload)
  });
  const body = await r.text();
  return { sent: r.ok, result: `HTTP ${r.status}: ${body.slice(0, 500)}` };
}
async function runReminderJob() {
  const d = new Date();
  const plus3 = new Date(d); plus3.setDate(d.getDate() + 3);
  const date3 = plus3.toISOString().slice(0, 10);
  const schedules = db.prepare("SELECT * FROM schedules WHERE start_date=? OR end_date=?").all(date3, date3);
  for (const schedule of schedules) {
    const type = schedule.start_date === date3 ? "start" : "end";
    const users = db.prepare(`SELECT u.* FROM users u JOIN favorites f ON f.kakao_user_id=u.kakao_user_id
      WHERE f.schedule_id=? AND u.notify_consent=1 AND u.phone IS NOT NULL`).all(schedule.id);
    for (const user of users) {
      const exists = db.prepare("SELECT id FROM notification_logs WHERE kakao_user_id=? AND schedule_id=? AND notice_type=? AND date(sent_at)=date('now')").get(user.kakao_user_id, schedule.id, type);
      if (exists) continue;
      try {
        const result = await sendBizMessage(user, schedule, type);
        db.prepare("INSERT INTO notification_logs(kakao_user_id,schedule_id,notice_type,result) VALUES (?,?,?,?)")
          .run(user.kakao_user_id, schedule.id, type, result.result);
      } catch (e) {
        db.prepare("INSERT INTO notification_logs(kakao_user_id,schedule_id,notice_type,result) VALUES (?,?,?,?)")
          .run(user.kakao_user_id, schedule.id, type, `발송 오류: ${e.message}`);
      }
    }
  }
}
cron.schedule("0 9 * * *", () => runReminderJob().catch(console.error), { timezone: "Asia/Seoul" });

app.listen(PORT, () => {
  console.log(`복지.zip 챗봇 서버 실행: http://localhost:${PORT}`);
  console.log(`카카오 스킬 URL: ${process.env.BASE_URL || `http://localhost:${PORT}`}/kakao/skill`);
});
