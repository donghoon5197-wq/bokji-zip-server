
import express from "express";
import dotenv from "dotenv";
import cron from "node-cron";
import Database from "better-sqlite3";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { randomInt } from "node:crypto";

dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();

app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

app.get("/", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

const PORT = Number(process.env.PORT || 3000);

// 데이터 폴더 생성
const dataDir = path.join(__dirname, "data");
fs.mkdirSync(dataDir, { recursive: true });

const db = new Database(path.join(dataDir, "bokji.zip.db"));
db.pragma("journal_mode = WAL");

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  kakao_user_id TEXT PRIMARY KEY,
  age INTEGER,
  region TEXT,
  income INTEGER,
  household INTEGER,
  job TEXT,
  phone TEXT,
  notify_consent INTEGER DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  policy_id TEXT,
  policy_name TEXT NOT NULL,
  agency TEXT,
  description TEXT,
  start_date TEXT,
  end_date TEXT,
  announce_date TEXT,
  official_url TEXT,
  source TEXT DEFAULT '관리자 등록',
  verified INTEGER DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS favorites (
  kakao_user_id TEXT NOT NULL,
  schedule_id INTEGER NOT NULL,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (kakao_user_id, schedule_id)
);

CREATE TABLE IF NOT EXISTS notification_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kakao_user_id TEXT,
  schedule_id INTEGER,
  notice_type TEXT,
  sent_at TEXT DEFAULT CURRENT_TIMESTAMP,
  result TEXT
);

CREATE TABLE IF NOT EXISTS link_codes (
  code TEXT PRIMARY KEY,
  schedule_id INTEGER NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
`);

const clean = v => String(v ?? "").trim();

const adminOnly = (req, res, next) => {
  if (
    !process.env.ADMIN_TOKEN ||
    req.headers["x-admin-token"] !== process.env.ADMIN_TOKEN
  ) {
    return res.status(401).json({
      error: "관리자 인증이 필요합니다."
    });
  }

  next();
};

// 카카오톡 응답 생성
function kakaoReply(text, quickReplies = []) {
  const response = {
    version: "2.0",
    template: {
      outputs: [
        {
          simpleText: { text }
        }
      ]
    }
  };

  if (quickReplies.length) {
    response.template.quickReplies = quickReplies.slice(0, 10).map(x => ({
      label: x.label.slice(0, 14),
      action: "message",
      messageText: x.value
    }));
  }

  return response;
}

const qr = (label, value = label) => ({ label, value });

// Gemini AI 상담
async function askGemini(question, user = null) {
  const apiKey = clean(process.env.GEMINI_API_KEY);

  if (!apiKey) {
    throw new Error(
      "Gemini API 키가 설정되지 않았습니다. Render Environment에 GEMINI_API_KEY를 등록해 주세요."
    );
  }

  const model =
    clean(process.env.GEMINI_MODEL) || "gemini-3.8-flash";

  const profile = user
    ? [
        user.age ? `나이: ${user.age}세` : "",
        user.region ? `거주 지역: ${user.region}` : "",
        user.job ? `직업 상태: ${user.job}` : "",
        user.income ? `월 소득(만원): ${user.income}` : "",
        user.household ? `가구원 수: ${user.household}명` : ""
      ]
        .filter(Boolean)
        .join("\n")
    : "등록된 사용자 정보 없음";

  const prompt = `
너는 대한민국 복지·청년정책을 쉽게 설명하는 카카오톡 상담 도우미 '복지.zip'이야.
반드시 한국어로, 카카오톡에서 읽기 편한 간결한 문장으로 답변해.

[중요한 정확성 규칙]
- 실시간 웹 검색이나 정부 정책 데이터베이스에 연결되어 있지 않다.
- 현재 모집 중인지, 예산이 남았는지, 신청 기간·지원 금액·자격 요건이 확정적인지 추측하지 마.
- 확실하지 않은 정책명, 금액, 날짜, 소득 기준, 신청 링크를 만들어내지 마.
- 정책별 세부 조건은 사업연도·지역·공고에 따라 달라질 수 있다고 안내해.
- 최신 정보 확인이 필요한 경우 정부24(https://www.gov.kr), 복지로(https://www.bokjiro.go.kr), 온통청년(https://www.youthcenter.go.kr) 등 공식 사이트에서 확인하도록 안내해.
- 사용자의 정보가 부족하면 답을 지어내지 말고, 필요한 조건을 한 번에 하나씩 질문해.
- 개인별 수급 가능 여부를 확정 판정하지 말고 '가능성이 있는 제도'와 '공식 확인이 필요한 조건'을 구분해.
- 의료·법률·금융 등 복지정책 외의 질문은 간단히 안내하고 관련 공식기관 확인을 권장해.
- 답변은 900자 이내로 작성해.

[사용자 프로필]
${profile}

[사용자 질문]
${question}
`.trim();

  const endpoint =
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [
        {
          role: "user",
          parts: [{ text: prompt }]
        }
      ],
      generationConfig: {
        temperature: 0.35,
        maxOutputTokens: 700
      }
    }),
    signal: AbortSignal.timeout(20000)
  });

  const payloadText = await response.text();

  let payload;
  try {
    payload = JSON.parse(payloadText);
  } catch {
    throw new Error(
      `Gemini 응답을 해석할 수 없습니다. HTTP ${response.status}`
    );
  }

  if (!response.ok) {
    const message =
      payload?.error?.message || `HTTP ${response.status}`;

    throw new Error(`Gemini API 오류: ${message}`);
  }

  const answer = (
    payload?.candidates?.[0]?.content?.parts || []
  )
    .map(part => part.text || "")
    .join("\n")
    .trim();

  if (!answer) {
    const reason =
      payload?.candidates?.[0]?.finishReason || "응답 없음";

    throw new Error(
      `Gemini가 답변을 생성하지 못했습니다. (${reason})`
    );
  }

  return answer.slice(0, 950);
}

// 사용자 정보
function getUser(id) {
  return db
    .prepare("SELECT * FROM users WHERE kakao_user_id=?")
    .get(id);
}

function upsertUser(id, fields) {
  const old = getUser(id) || {};
  const v = { ...old, ...fields };

  db.prepare(`
    INSERT INTO users (
      kakao_user_id,
      age,
      region,
      income,
      household,
      job,
      phone,
      notify_consent,
      updated_at
    )
    VALUES (
      @kakao_user_id,
      @age,
      @region,
      @income,
      @household,
      @job,
      @phone,
      @notify_consent,
      CURRENT_TIMESTAMP
    )
    ON CONFLICT(kakao_user_id) DO UPDATE SET
      age=excluded.age,
      region=excluded.region,
      income=excluded.income,
      household=excluded.household,
      job=excluded.job,
      phone=excluded.phone,
      notify_consent=excluded.notify_consent,
      updated_at=CURRENT_TIMESTAMP
  `).run({
    kakao_user_id: id,
    age: v.age ?? null,
    region: v.region ?? null,
    income: v.income ?? null,
    household: v.household ?? null,
    job: v.job ?? null,
    phone: v.phone ?? null,
    notify_consent: v.notify_consent ?? 0
  });

  return getUser(id);
}

// 서버 상태 확인
app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "bokji.zip-kakao"
  });
});

// 카카오톡 오픈빌더 스킬 엔드포인트
app.post("/kakao/skill", async (req, res) => {
  try {
    const userId = clean(req.body?.userRequest?.user?.id);
    const utterance = clean(req.body?.userRequest?.utterance);

    if (!userId) {
      return res.json(
        kakaoReply(
          "사용자 정보를 확인할 수 없습니다. 채널 관리자에게 문의해 주세요."
        )
      );
    }

    const msg = utterance.replace(/\s+/g, " ").trim();
    const user = getUser(userId);

    // 홈페이지에서 발급한 6자리 연결 코드 처리
    const codeMatch = msg.match(/^(?:연결코드\s*)?(\d{6})$/);

    if (codeMatch) {
      const code = codeMatch[1];

      const linked = db.prepare(`
        SELECT s.*, l.code
        FROM link_codes l
        JOIN schedules s ON s.id = l.schedule_id
        WHERE l.code = ?
          AND l.expires_at > ?
      `).get(code, new Date().toISOString());

      if (!linked) {
        return res.json(
          kakaoReply(
            "연결 코드가 유효하지 않거나 만료되었습니다.\n홈페이지에서 새 연결 코드를 발급해 주세요."
          )
        );
      }

      const save = db.transaction(() => {
        db.prepare(`
          INSERT OR IGNORE INTO favorites (
            kakao_user_id,
            schedule_id
          )
          VALUES (?, ?)
        `).run(userId, linked.id);

        db.prepare(
          "DELETE FROM link_codes WHERE code = ?"
        ).run(code);
      });

      save();

      return res.json(
        kakaoReply(
          `정책 일정이 카카오톡에 저장되었습니다! 🎉

정책명: ${linked.policy_name}

신청 기간:
${linked.start_date || "미확인"} ~ ${linked.end_date || "미확인"}

이제 '정책 일정표'를 입력하면 저장한 일정을 다시 확인할 수 있습니다.`,
          [
            qr("정책 일정표"),
            qr("관심 정책"),
            qr("메뉴")
          ]
        )
      );
    }

    // 처음 메뉴
    if (/^(처음|처음으로|메뉴|도움말|시작)$/.test(msg)) {
      return res.json(
        kakaoReply(
          "안녕하세요! 복지.zip입니다.\n원하는 서비스를 선택해 주세요.",
          [
            qr("맞춤 정책 찾기", "맞춤 정책 찾기"),
            qr("정책 일정표", "정책 일정표"),
            qr("관심 정책", "관심 정책"),
            qr("내 정보 설정", "내 정보 설정")
          ]
        )
      );
    }

    // 맞춤 정책 찾기
    if (/맞춤 정책|정책 검색|정책 찾아/.test(msg)) {
      return res.json(
        kakaoReply(
          "정책 검색을 위해 나이를 숫자로 입력해 주세요. (예: 24)",
          [qr("메뉴", "메뉴")]
        )
      );
    }

    // 나이 입력
    if (/^\d{1,3}$/.test(msg) && Number(msg) <= 110) {
      upsertUser(userId, {
        age: Number(msg),
        region: user?.region,
        income: user?.income,
        household: user?.household,
        job: user?.job,
        phone: user?.phone,
        notify_consent: user?.notify_consent
      });

      return res.json(
        kakaoReply(
          "거주 지역을 선택해 주세요.",
          [
            "서울", "부산", "대구", "인천", "광주",
            "대전", "울산", "세종", "경기", "강원",
            "충북", "충남", "전북", "전남", "경북",
            "경남", "제주"
          ].map(x => qr(x))
        )
      );
    }

    // 지역 입력
    if (
      [
        "서울", "부산", "대구", "인천", "광주",
        "대전", "울산", "세종", "경기", "강원",
        "충북", "충남", "전북", "전남", "경북",
        "경남", "제주"
      ].includes(msg)
    ) {
      upsertUser(userId, {
        age: user?.age,
        region: msg,
        income: user?.income,
        household: user?.household,
        job: user?.job,
        phone: user?.phone,
        notify_consent: user?.notify_consent
      });

      return res.json(
        kakaoReply(
          "직업 상태를 선택해 주세요.",
          [
            "학생", "취업준비생", "직장인", "자영업",
            "창업 준비", "실업·구직 중", "육아·가사",
            "은퇴", "무직·기타"
          ].map(x => qr(x))
        )
      );
    }

    // 직업 입력
    const jobMap = {
      "학생": "학생",
      "취업준비생": "취업준비",
      "직장인": "근로",
      "자영업": "자영업",
      "창업 준비": "창업",
      "실업·구직 중": "실업",
      "육아·가사": "육아",
      "은퇴": "은퇴",
      "무직·기타": "무직"
    };

    if (jobMap[msg]) {
      upsertUser(userId, {
        age: user?.age,
        region: user?.region,
        income: user?.income,
        household: user?.household,
        job: jobMap[msg],
        phone: user?.phone,
        notify_consent: user?.notify_consent
      });

      return res.json(
        kakaoReply(
          "기본 정보가 저장되었습니다. 정책 검색에 사용할 키워드를 입력하거나 전체 정책을 보려면 '전체'라고 입력해 주세요.",
          [
            qr("전체"),
            qr("주거"),
            qr("취업"),
            qr("교육"),
            qr("생활지원")
          ]
        )
      );
    }

    // 정책 일정표
    if (
      msg === "정책 일정표" ||
      /일정표|신청 일정|마감 일정/.test(msg)
    ) {
      const rows = db.prepare(`
        SELECT s.*
        FROM schedules s
        JOIN favorites f ON f.schedule_id = s.id
        WHERE f.kakao_user_id = ?
        ORDER BY s.start_date IS NULL, s.start_date
        LIMIT 8
      `).all(userId);

      const list = rows.length
        ? rows
            .map(s =>
              `• ${s.policy_name}\n  신청: ${s.start_date || "미확인"} ~ ${s.end_date || "미확인"}`
            )
            .join("\n")
        : "";

      return res.json(
        kakaoReply(
          list
            ? `저장한 정책 일정입니다.\n\n${list}\n\n※ 일정은 공식 공고 확인이 필요합니다.`
            : "저장한 정책 일정이 없습니다. 홈페이지에서 정책을 선택하고 카카오톡 연결 코드를 발급해 주세요.",
          [
            qr("관심 정책", "관심 정책"),
            qr("메뉴", "메뉴")
          ]
        )
      );
    }

    // 관심 정책
    if (msg === "관심 정책" || msg === "관심정책") {
      const rows = db.prepare(`
        SELECT s.*
        FROM schedules s
        JOIN favorites f ON f.schedule_id = s.id
        WHERE f.kakao_user_id = ?
        ORDER BY s.start_date IS NULL, s.start_date
        LIMIT 8
      `).all(userId);

      return res.json(
        kakaoReply(
          rows.length
            ? rows
                .map(s =>
                  `• ${s.policy_name}\n  신청 기간: ${s.start_date || "미확인"} ~ ${s.end_date || "미확인"}`
                )
                .join("\n\n")
            : "저장한 관심 정책이 없습니다. 홈페이지에서 정책을 선택하고 연결 코드를 발급해 주세요.",
          [
            qr("정책 일정표"),
            qr("메뉴")
          ]
        )
      );
    }

    // 내 정보 설정
    if (msg === "내 정보 설정") {
      return res.json(
        kakaoReply(
          `저장된 정보
나이: ${user?.age ?? "미입력"}세
지역: ${user?.region ?? "미입력"}
직업: ${user?.job ?? "미입력"}

'맞춤 정책 찾기'를 선택해 정보를 다시 입력할 수 있습니다.`,
          [
            qr("맞춤 정책 찾기"),
            qr("메뉴")
          ]
        )
      );
    }

    // Gemini 일반 상담
    const question =
      msg === "전체"
        ? "내 상황에서 확인해 볼 만한 대표적인 복지·청년정책 분야를 알려줘. 최신 모집 여부는 단정하지 마."
        : msg;

    const answer = await askGemini(question, user);

    return res.json(
      kakaoReply(answer, [
        qr("청년 지원금"),
        qr("주거 지원"),
        qr("취업 지원"),
        qr("교육 지원"),
        qr("정책 일정표"),
        qr("메뉴")
      ])
    );

  } catch (e) {
    console.error(e);

    return res.json(
      kakaoReply(
        "일시적인 오류가 발생했습니다. 잠시 후 다시 시도해 주세요."
      )
    );
  }
});

// 정책 일정 전체 조회
app.get("/api/schedules", (_req, res) => {
  res.json(
    db.prepare(`
      SELECT *
      FROM schedules
      ORDER BY start_date IS NULL, start_date
    `).all()
  );
});

// 홈페이지 정책 선택 및 연결 코드 발급
app.post("/api/web-selections", (req, res) => {
  try {
    const {
      policy_id,
      policy_name,
      agency,
      description,
      start_date,
      end_date,
      official_url,
      source
    } = req.body || {};

    const datePattern = /^\d{4}-\d{2}-\d{2}$/;

    if (!clean(policy_name)) {
      return res.status(400).json({
        error: "정책명이 필요합니다."
      });
    }

    if (
      !datePattern.test(clean(start_date)) ||
      !datePattern.test(clean(end_date))
    ) {
      return res.status(400).json({
        error: "신청 시작일과 마감일을 정확하게 입력해 주세요."
      });
    }

    if (start_date > end_date) {
      return res.status(400).json({
        error: "마감일은 시작일보다 빠를 수 없습니다."
      });
    }

    // 날짜 유효성 확인
    const start = new Date(start_date + "T00:00:00Z");
    const end = new Date(end_date + "T00:00:00Z");

    if (
      Number.isNaN(start.getTime()) ||
      Number.isNaN(end.getTime()) ||
      start.toISOString().slice(0, 10) !== start_date ||
      end.toISOString().slice(0, 10) !== end_date
    ) {
      return res.status(400).json({
        error: "존재하지 않는 날짜입니다."
      });
    }

    // 공식 URL 확인
    let officialUrl = "";

    if (clean(official_url)) {
      try {
        const parsed = new URL(clean(official_url));

        if (
          parsed.protocol === "https:" ||
          parsed.protocol === "http:"
        ) {
          officialUrl = parsed.href;
        }
      } catch {
        officialUrl = "";
      }
    }

    // 정책 일정 저장
    const result = db.prepare(`
      INSERT INTO schedules (
        policy_id,
        policy_name,
        agency,
        description,
        start_date,
        end_date,
        official_url,
        source,
        verified
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
    `).run(
      clean(policy_id),
      clean(policy_name),
      clean(agency),
      clean(description),
      start_date,
      end_date,
      officialUrl,
      clean(source) || "홈페이지 선택"
    );

    // 6자리 연결 코드 생성
    let code;

    for (let i = 0; i < 20; i++) {
      const candidate = String(
        randomInt(0, 1000000)
      ).padStart(6, "0");

      const exists = db.prepare(
        "SELECT code FROM link_codes WHERE code = ?"
      ).get(candidate);

      if (!exists) {
        code = candidate;
        break;
      }
    }

    if (!code) {
      db.prepare(
        "DELETE FROM schedules WHERE id = ?"
      ).run(result.lastInsertRowid);

      return res.status(500).json({
        error: "연결 코드 생성에 실패했습니다. 다시 시도해 주세요."
      });
    }

    // 연결 코드 유효기간 30분
    const expiresAt = new Date(
      Date.now() + 30 * 60 * 1000
    ).toISOString();

    db.prepare(`
      INSERT INTO link_codes (
        code,
        schedule_id,
        expires_at
      )
      VALUES (?, ?, ?)
    `).run(
      code,
      result.lastInsertRowid,
      expiresAt
    );

    return res.json({
      ok: true,
      code,
      policy_name: clean(policy_name),
      start_date,
      end_date,
      expires_at: expiresAt
    });

  } catch (error) {
    console.error("정책 일정 저장 오류:", error);

    return res.status(500).json({
      error: "정책 일정 저장 중 오류가 발생했습니다."
    });
  }
});

// 관리자 정책 일정 등록
app.post("/api/admin/schedules", adminOnly, (req, res) => {
  const {
    policy_id,
    policy_name,
    agency,
    description,
    start_date,
    end_date,
    announce_date,
    official_url,
    source,
    verified
  } = req.body || {};

  if (!clean(policy_name)) {
    return res.status(400).json({
      error: "policy_name은 필수입니다."
    });
  }

  const result = db.prepare(`
    INSERT INTO schedules (
      policy_id,
      policy_name,
      agency,
      description,
      start_date,
      end_date,
      announce_date,
      official_url,
      source,
      verified
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    clean(policy_id),
    clean(policy_name),
    clean(agency),
    clean(description),
    clean(start_date) || null,
    clean(end_date) || null,
    clean(announce_date) || null,
    clean(official_url),
    clean(source) || "관리자 등록",
    verified ? 1 : 0
  );

  res.json({
    ok: true,
    id: result.lastInsertRowid
  });
});

// 관리자 정책 일정 삭제
app.delete("/api/admin/schedules/:id", adminOnly, (req, res) => {
  db.prepare(
    "DELETE FROM schedules WHERE id = ?"
  ).run(Number(req.params.id));

  res.json({ ok: true });
});

// 관심 정책 저장 API
app.post("/api/favorites", (req, res) => {
  const { kakao_user_id, schedule_id } = req.body || {};

  if (!kakao_user_id || !schedule_id) {
    return res.status(400).json({
      error: "kakao_user_id와 schedule_id가 필요합니다."
    });
  }

  db.prepare(`
    INSERT OR IGNORE INTO favorites (
      kakao_user_id,
      schedule_id
    )
    VALUES (?, ?)
  `).run(kakao_user_id, schedule_id);

  res.json({ ok: true });
});

// 알림 수신 동의 저장
app.post("/api/notification-consent", (req, res) => {
  const { kakao_user_id, phone, consent } = req.body || {};

  if (!kakao_user_id || !phone || consent !== true) {
    return res.status(400).json({
      error: "사용자 ID, 전화번호, 명시적 동의가 필요합니다."
    });
  }

  upsertUser(kakao_user_id, {
    ...getUser(kakao_user_id),
    phone: clean(phone),
    notify_consent: 1
  });

  res.json({
    ok: true,
    message: "알림 수신 동의가 저장되었습니다."
  });
});

// 카카오 알림톡 발송 어댑터
async function sendBizMessage(user, schedule, noticeType) {
  if (
    !process.env.BIZMSG_API_URL ||
    !process.env.BIZMSG_API_TOKEN ||
    !process.env.BIZMSG_TEMPLATE_CODE
  ) {
    console.log(
      "[알림 미발송: 발송사 설정 필요]",
      user.kakao_user_id,
      schedule.policy_name,
      noticeType
    );

    return {
      sent: false,
      result: "BIZMSG 미설정 - 개발 모드 로그 기록"
    };
  }

  const payload = {
    to: user.phone,
    senderKey: process.env.BIZMSG_SENDER_KEY,
    templateCode: process.env.BIZMSG_TEMPLATE_CODE,
    variables: {
      "#{정책명}": schedule.policy_name,
      "#{신청시작일}": schedule.start_date || "미확인",
      "#{신청마감일}": schedule.end_date || "미확인",
      "#{안내구분}":
        noticeType === "start"
          ? "신청 시작 안내"
          : "신청 마감 임박 안내",
      "#{공식URL}":
        schedule.official_url || "https://www.gov.kr/"
    }
  };

  const r = await fetch(process.env.BIZMSG_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${process.env.BIZMSG_API_TOKEN}`
    },
    body: JSON.stringify(payload)
  });

  const body = await r.text();

  return {
    sent: r.ok,
    result: `HTTP ${r.status}: ${body.slice(0, 500)}`
  };
}

// 신청 시작일·마감일 알림 확인
async function runReminderJob() {
  const d = new Date();

  const plus3 = new Date(d);
  plus3.setDate(d.getDate() + 3);

  const date3 = plus3.toISOString().slice(0, 10);

  const schedules = db.prepare(`
    SELECT *
    FROM schedules
    WHERE start_date = ? OR end_date = ?
  `).all(date3, date3);

  for (const schedule of schedules) {
    const type =
      schedule.start_date === date3 ? "start" : "end";

    const users = db.prepare(`
      SELECT u.*
      FROM users u
      JOIN favorites f
        ON f.kakao_user_id = u.kakao_user_id
      WHERE f.schedule_id = ?
        AND u.notify_consent = 1
        AND u.phone IS NOT NULL
    `).all(schedule.id);

    for (const user of users) {
      const exists = db.prepare(`
        SELECT id
        FROM notification_logs
        WHERE kakao_user_id = ?
          AND schedule_id = ?
          AND notice_type = ?
          AND date(sent_at) = date('now')
      `).get(
        user.kakao_user_id,
        schedule.id,
        type
      );

      if (exists) continue;

      try {
        const result = await sendBizMessage(
          user,
          schedule,
          type
        );

        db.prepare(`
          INSERT INTO notification_logs (
            kakao_user_id,
            schedule_id,
            notice_type,
            result
          )
          VALUES (?, ?, ?, ?)
        `).run(
          user.kakao_user_id,
          schedule.id,
          type,
          result.result
        );

      } catch (e) {
        db.prepare(`
          INSERT INTO notification_logs (
            kakao_user_id,
            schedule_id,
            notice_type,
            result
          )
          VALUES (?, ?, ?, ?)
        `).run(
          user.kakao_user_id,
          schedule.id,
          type,
          `발송 오류: ${e.message}`
        );
      }
    }
  }
}

// 매일 오전 9시 알림 확인
cron.schedule(
  "0 9 * * *",
  () => runReminderJob().catch(console.error),
  { timezone: "Asia/Seoul" }
);

// 서버 실행
app.listen(PORT, () => {
  console.log(
    `복지.zip 챗봇 서버 실행: http://localhost:${PORT}`
  );

  console.log(
    `카카오 스킬 URL: ${process.env.BASE_URL || `http://localhost:${PORT}`}/kakao/skill`
  );
});

