/**
 * Vercel Serverless Function: /api/voice
 * - GET  /api/voice : Gemini 오디오 음성인식 연동 상태 확인
 * - POST /api/voice : 아이폰/웹 녹음 오디오(Base64) 또는 텍스트를 Gemini 멀티모달 API로 직접 분석
 *
 * Vercel 환경변수 설정:
 *   GEMINI_API_KEY = Google AI Studio에서 발급받은 API 키 (필수)
 *   GEMINI_MODEL   = 기본값 "gemini-2.5-flash" (선택)
 */

function setCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Cache-Control", "no-store");
}

async function parseJsonBody(req) {
  if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) {
    return req.body;
  }
  if (typeof req.body === "string" && req.body.trim()) {
    try {
      return JSON.parse(req.body);
    } catch (e) {
      return {};
    }
  }
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        resolve({});
      }
    });
    req.on("error", () => resolve({}));
  });
}

function cleanMimeType(rawMime) {
  const base = String(rawMime || "audio/mp4").split(";")[0].trim().toLowerCase();
  const allowed = new Set([
    "audio/mp4",
    "audio/webm",
    "audio/ogg",
    "audio/wav",
    "audio/mpeg",
    "audio/mp3",
    "audio/aac",
    "audio/flac",
    "audio/x-m4a",
    "audio/m4a"
  ]);
  if (base === "audio/x-m4a" || base === "audio/m4a") return "audio/mp4";
  return allowed.has(base) ? base : "audio/mp4";
}

function stripJsonFence(text) {
  let s = String(text || "").trim();
  if (s.startsWith("```")) {
    s = s.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  }
  return s;
}

function buildIntentPrompt(userContext, transcriptHint) {
  const ctxJson = JSON.stringify(userContext || {});
  const hintLine = transcriptHint ? `\n참고 텍스트 발화: ${transcriptHint}` : "";
  return (
    "너는 만 60세 이상 한국 어르신을 돕는 음성 비서 앱 '동네벗'의 멀티모달 음성인식 및 의도 분석기야.\n" +
    "오디오가 주어지면 어르신 특유의 느린 발화, 사투리, 주변 소음, 약간 뭉개진 한국 지명(구청, 병원, 지하철역, 동네 이름 등)을 문맥에 맞게 정확히 한국어로 받아쓰고(transcript), 동시에 사용자의 의도를 파악해 반드시 아래 JSON 형식으로만 답해.\n" +
    "{\n" +
    '  "transcript": "어르신이 말씀하신 정확한 한국어 문장 (들리는 말이 없거나 잡음뿐이면 빈 문자열)",\n' +
    '  "action": "CALL_TAXI|LIST_FRIENDS|SET_DISTANCE|CREATE_ROOM|ENTER_ROOM|OPEN_ROOMS|LIST_ROOMS|OPEN_GIFTS|READ_GIFT_HISTORY|ADD_FAV_PLACE|DEL_FAV_PLACE|CANCEL_TAXI|POST_GREETING|READ_GREETINGS|LARGE_FONT|OPEN_SIGNUP|SMALL_TALK",\n' +
    '  "destination": string|null,\n' +
    '  "distance_km": number|null,\n' +
    '  "room_title": string|null,\n' +
    '  "room_index": number|null,\n' +
    '  "gift_category": "건강·홍삼"|"전통차·간식"|"과일·정육"|"꽃·화분"|"전체"|null,\n' +
    '  "place_name": string|null,\n' +
    '  "reply_speech": string|null\n' +
    "}\n" +
    "규칙:\n" +
    "1. 택시/차 호출 요청인데 목적지가 언급되지 않았으면(예: '택시 불러줘', '차 좀 잡아줘') action='CALL_TAXI', destination=null 로 반환해. 임의로 목적지를 지어내지 마.\n" +
    "2. 목적지가 있으면(예: '다리 아파서 노원구청 서류 떼러 가는데 차 좀 불러줘') action='CALL_TAXI', destination='노원구청' 처럼 핵심 장소명만 깔끔히 추출해.\n" +
    "3. 이웃 안부 듣기('이웃 안부 들려줘', '오늘 안부 읽어줘')는 READ_GREETINGS, 내 안부 남기기('안부 남길래')는 POST_GREETING.\n" +
    "4. 가까운 동네벗/친구 목록 요청은 LIST_FRIENDS (예: '걸어서 갈 만한 친구' -> distance_km=2, '10킬로 이내 친구' -> distance_km=10).\n" +
    "5. 모임방 개설은 CREATE_ROOM + room_title. 모임방 입장('1번 입장해줘', '파크골프방으로 입장해줘')은 ENTER_ROOM + room_title 및 room_index(1부터 시작). 내 모임방 목록 듣기('내 모임방 들려줘')는 OPEN_ROOMS. 선물하기('홍삼 선물 보여줘', '과일 선물')는 OPEN_GIFTS + gift_category, '선물함 읽어줘'는 READ_GIFT_HISTORY.\n" +
    "6. 글씨 키우기는 LARGE_FONT, 택시 취소는 CANCEL_TAXI, 자주 가는 곳 추가/삭제는 ADD_FAV_PLACE/DEL_FAV_PLACE + place_name.\n" +
    "7. 들리는 음성이 없거나 단순 잡음뿐이면 transcript='', action='SMALL_TALK', reply_speech='목소리가 잘 들리지 않았어요. 버튼을 다시 누르고 천천히 말씀해 주세요.' 로 반환해.\n" +
    "8. 일상 인사나 잡담이면 action='SMALL_TALK' 이고 따뜻하고 공손한 한국어 어르신 응대 문장을 reply_speech에 작성해.\n" +
    "9. 사용자 문맥에 inSimulatedCall=true 와 callPartner 가 있으면, 명령 실행 대신 통화 상대방(callPartner 어르신)이 방금 들은 말에 다정하고 자연스럽게 대답하는 한두 문장을 action='SMALL_TALK', reply_speech에 작성해.\n" +
    `사용자 문맥: ${ctxJson}${hintLine}`
  );
}

function buildTranscribePrompt(hintText) {
  const hintLine = hintText ? `\n입력 항목 안내: ${hintText}` : "";
  return (
    "너는 만 60세 이상 한국 어르신의 음성을 정확하게 한국어 텍스트로 받아쓰는 전용 음성인식기야.\n" +
    "오디오에 담긴 한국어 음성을 자연스럽고 정확하게 텍스트로 변환해 아래 JSON 형식으로만 답해.\n" +
    '{"transcript": "받아쓴 한국어 문장 (들리는 말이 없으면 빈 문자열)"}\n' +
    "규칙:\n" +
    "1. 사람 이름, 한국 지명(시/구/동/병원/역), 생년월일 숫자(예: '오팔년 시월 이십육일' -> '58년 10월 26일'), 카드 번호 등을 정확히 기록해.\n" +
    "2. 불필요한 설명이나 추임새 없이 사용자가 말한 내용만 transcript에 넣어." +
    hintLine
  );
}

async function callGemini(apiKey, modelName, parts) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 14000);
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts }],
        generationConfig: {
          responseMimeType: "application/json",
          temperature: 0.1
        }
      }),
      signal: controller.signal
    });
    const rawText = await resp.text();
    let body = {};
    try {
      body = rawText ? JSON.parse(rawText) : {};
    } catch (e) {
      body = { rawText };
    }
    return { status: resp.status, ok: resp.ok, body };
  } finally {
    clearTimeout(timeoutId);
  }
}

module.exports = async function handler(req, res) {
  setCors(res);

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  const envApiKey = String(process.env.GEMINI_API_KEY || "").trim();
  const primaryModel = String(process.env.GEMINI_MODEL || "gemini-2.5-flash").trim();

  if (req.method === "GET") {
    return res.status(200).json({
      ok: true,
      configured: Boolean(envApiKey),
      model: primaryModel,
      engine: envApiKey ? "gemini-audio" : "browser-fallback"
    });
  }

  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  const payload = await parseJsonBody(req);
  const apiKey = envApiKey || String(payload.geminiApiKey || "").trim();
  if (!apiKey) {
    return res.status(200).json({
      ok: false,
      configured: false,
      engine: "local-fallback",
      error: "Vercel 환경변수 GEMINI_API_KEY가 아직 설정되지 않았습니다."
    });
  }

  const mode = String(payload.mode || "intent").trim().toLowerCase();
  const audioBase64 = String(payload.audioBase64 || "").trim();
  const transcriptHint = String(payload.transcript || "").trim();
  const userContext = payload.userContext || {};
  const promptHint = String(payload.promptHint || "").trim();

  if (!audioBase64 && !transcriptHint) {
    return res.status(400).json({ ok: false, error: "audioBase64 또는 transcript가 필요합니다." });
  }

  const parts = [];
  if (mode === "transcribe") {
    parts.push({ text: buildTranscribePrompt(promptHint) });
  } else {
    parts.push({ text: buildIntentPrompt(userContext, transcriptHint) });
  }

  if (audioBase64) {
    parts.push({
      inlineData: {
        mimeType: cleanMimeType(payload.mimeType),
        data: audioBase64
      }
    });
  }

  try {
    let usedModel = primaryModel;
    let result = await callGemini(apiKey, usedModel, parts);

    if (!result.ok && (result.status === 404 || result.status === 400) && usedModel !== "gemini-2.0-flash") {
      usedModel = "gemini-2.0-flash";
      result = await callGemini(apiKey, usedModel, parts);
    }

    if (!result.ok) {
      const apiErr = result.body?.error?.message || `Gemini HTTP ${result.status}`;
      return res.status(200).json({
        ok: false,
        configured: true,
        engine: "error",
        error: apiErr
      });
    }

    const candidateText = result.body?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    const parsed = JSON.parse(stripJsonFence(candidateText));

    if (mode === "transcribe") {
      return res.status(200).json({
        ok: true,
        configured: true,
        engine: "gemini-audio",
        model: usedModel,
        transcript: String(parsed.transcript || "").trim()
      });
    }

    return res.status(200).json({
      ok: true,
      configured: true,
      engine: audioBase64 ? "gemini-audio" : "gemini-llm",
      model: usedModel,
      transcript: String(parsed.transcript || transcriptHint || "").trim(),
      action: parsed.action || "SMALL_TALK",
      destination: parsed.destination || null,
      distance_km: parsed.distance_km !== undefined ? parsed.distance_km : null,
      room_title: parsed.room_title || null,
      room_index: parsed.room_index !== undefined ? parsed.room_index : null,
      gift_category: parsed.gift_category || null,
      place_name: parsed.place_name || null,
      reply_speech: parsed.reply_speech || null
    });
  } catch (err) {
    return res.status(200).json({
      ok: false,
      configured: true,
      engine: "error",
      error: String(err && err.message ? err.message : err)
    });
  }
};
