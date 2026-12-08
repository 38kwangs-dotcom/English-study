/**
 * 🤖 텔레그램 '1봇 3AI 회의' 봇 — Cloudflare Workers 단일 파일
 * ────────────────────────────────────────────────────────────
 * 메시지 하나를 보내면 세 단계로 의논해서 답합니다.
 *   1단계 제안자 · Gemini   — 초안, 근거, 실행안
 *   2단계 반박자 · Groq     — 위험, 반론, 빠진 것
 *   3단계 의장   · Gemini   — 최종 결론, 지금 할 일
 *
 * 필요한 Secret (Cloudflare → Worker → Settings → Variables and Secrets)
 *   TELEGRAM_BOT_TOKEN  (필수) @BotFather 가 준 토큰
 *   GEMINI_API_KEY      (필수) Google AI Studio 무료 키
 *   GROQ_API_KEY        (필수) console.groq.com 무료 키
 *   ALLOWED_CHAT_ID     (선택) 이 chat_id 들만 사용 허용. 쉼표로 여러 개
 *   GEMINI_MODEL        (선택) 기본 gemini-4-hydrogen
 *   GROQ_MODEL          (선택) 기본 openai/gpt-oss-120b
 *   CHAIR_MODEL         (선택) 의장 모델. 기본은 GEMINI_MODEL 과 같음
 *   SETUP_KEY           (선택) /setup?key=... 로 웹훅을 바꿀 때 쓰는 암호
 *
 * 외부 패키지 없음. 표준 fetch / crypto 만 사용합니다.
 */

// ── 기본값 ────────────────────────────────────────────────────────────
const TELEGRAM_API = "https://api.telegram.org";
const GEMINI_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/models";
const GROQ_ENDPOINT = "https://api.groq.com/openai/v1/chat/completions";

// 모델이 단종되면 다음 후보로 자동 재시도합니다 (앞에서부터 시도).
const DEFAULT_GEMINI_MODELS = ["gemini-4-hydrogen", "gemini-3.5-flash-lite", "gemini-2.5-flash"];
const DEFAULT_GROQ_MODELS = ["openai/gpt-oss-120b", "openai/gpt-oss-20b", "llama-3.3-70b-versatile"];

const TG_TEXT_LIMIT = 3800; // 텔레그램 4096자 제한보다 안전하게
// Cloudflare 는 응답을 보낸 뒤 ctx.waitUntil 작업을 최대 30초까지만 이어 줍니다.
// 세 단계를 그 안에 끝내도록 전체 예산을 잡습니다.
const WORK_BUDGET_MS = 27000;
const MAX_QUESTION_CHARS = 3500;

// ── 회의 역할 지시문 ──────────────────────────────────────────────────
const PROMPT = {
  proposer: [
    "당신은 세 AI가 참여하는 회의에서 '제안자' 역할입니다.",
    "사용자의 질문을 받으면, 가장 실행 가능한 안을 먼저 내놓습니다.",
    "",
    "출력 규칙",
    "- 한국어로 답합니다.",
    "- 텔레그램 메시지에 그대로 들어갑니다. 표(table), #제목, 과한 이모지는 쓰지 말고 짧은 문단과 '•' 목록만 씁니다.",
    "- 분량은 300~400단어.",
    "- 순서: 결론 한 문장 → 근거 2~3가지 → 실행 순서 → 주의할 점 1~2가지.",
    "- 확인하지 않은 사실이나 숫자는 단정하지 말고 '확인 필요'라고 적습니다.",
    "- 인사말·서론 없이 바로 본론부터 씁니다.",
  ].join("\n"),

  critic: [
    "당신은 회의의 '반박자'입니다.",
    "제안자의 답변을 읽고, 그 답이 틀렸거나 위험하거나 현실성이 떨어지는 부분을 구체적으로 지적합니다.",
    "",
    "출력 규칙",
    "- 한국어, 텔레그램에 바로 들어갈 짧은 문단과 '•' 목록. 250~350단어.",
    "- 순서: 한 줄 총평 → 놓친 위험 2~3개(각각 왜 문제인지) → 근거가 약한 주장 → 더 나은 대안 1~2개 → 반드시 확인해야 할 것.",
    "- 제안자의 좋은 점은 한 줄로 인정합니다.",
    "- 질문에 없는 사실을 지어내지 않습니다. 모르면 '확인 필요'라고 합니다.",
    "- 같은 말 반복, 과장, 겁주기식 표현은 쓰지 않습니다.",
  ].join("\n"),

  chair: [
    "당신은 회의의 '의장'입니다.",
    "제안자와 반박자의 의견을 모두 읽고, 사용자가 바로 결정할 수 있는 최종 결론을 정리합니다.",
    "",
    "출력 규칙",
    "- 한국어, 텔레그램에 그대로 들어갈 문단과 '•' 목록. 300~400단어.",
    "- 순서: ① 결론(두 문장 이내, 단정적으로) ② 핵심 근거 3개 ③ 지금 할 일(순서대로, 각 한 줄) ④ 위험과 대비 ⑤ 아직 확인이 필요한 것.",
    "- 두 의견이 갈린 지점은 '무엇이 갈렸고, 왜 한쪽을 택했는지' 한두 줄로 밝힙니다.",
    "- 반박자의 지적을 반드시 반영합니다. 반영했으면 어디에 반영했는지 드러나게 씁니다.",
    "- 주어진 두 의견에 없는 사실을 새로 만들지 않습니다.",
  ].join("\n"),
};

const START_TEXT = [
  "👋 AI 회의 봇이에요.",
  "",
  "질문을 하나 보내면 세 AI가 차례로 의논합니다.",
  "1️⃣ 제안자 (Gemini) — 초안·근거·실행안",
  "2️⃣ 반박자 (Groq) — 위험·반대 의견·빠진 것",
  "3️⃣ 의장 (Gemini) — 최종 결론·지금 할 일",
  "",
  "예) 오클랜드에서 차 없이 두 아이 키우며 살 수 있을까?",
  "예) 두 딸 유학지, 브리즈번과 멜버른 중 어디가 나을까?",
  "",
  "바로 궁금한 걸 보내 보세요. 사용법은 /help 에 있어요.",
].join("\n");

const HELP_TEXT = [
  "📖 사용법",
  "",
  "① 회의할 내용을 그냥 메시지로 보내면 됩니다.",
  "② 세 단계가 끝나면 결과가 세 덩어리로 도착합니다.",
  "   1️⃣ 제안자 → 2️⃣ 반박자 → 3️⃣ 의장(최종)",
  "③ 진행 상황은 처음에 뜬 '🗣️ AI 회의' 메시지가 실시간으로 바뀝니다.",
  "",
  "명령어",
  "/start 처음 안내",
  "/help 이 도움말",
  "/myid 내 chat_id 보기 (ALLOWED_CHAT_ID 설정용)",
  "/models 지금 쓰는 AI 모델 보기",
  "/status 웹훅 연결 상태",
  "/ping 응답 확인",
  "",
  "알아 둘 것",
  "• 글(텍스트)만 넣을 수 있어요. 사진·파일은 아직 안 됩니다.",
  "• 한 번에 20~40초 걸립니다. 세 단계를 차례로 돌리기 때문이에요.",
  "• 그룹에서는 봇 이름을 부르거나(@봇이름) 봇 메시지에 답장할 때만 반응합니다.",
  "• 무료 키는 하루 사용량 한도가 있어서, 많이 쓰면 잠시 쉬어야 합니다.",
].join("\n");

// ── 워커 진입점 ───────────────────────────────────────────────────────
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const cfg = config(env || {});

    try {
      if (request.method === "POST") {
        return await handleWebhook(request, cfg, ctx);
      }
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response("Method Not Allowed", { status: 405 });
      }

      const setup = url.searchParams.get("setup");
      if (setup !== null) return await renderSetup(cfg, url, setup);
      if (url.pathname === "/health") {
        return json({
          ok: true,
          telegram: Boolean(cfg.token),
          gemini: Boolean(cfg.geminiKey),
          groq: Boolean(cfg.groqKey),
          models: {
            proposer: cfg.geminiModels[0],
            critic: cfg.groqModels[0],
            chair: cfg.chairModels[0],
          },
        });
      }
      return await renderHome(cfg, url);
    } catch (err) {
      const message = (err && err.message) || String(err);
      return htmlPage(
        "오류",
        `<h1>문제가 생겼어요</h1>
         <div class="card"><code>${escapeHtml(message)}</code></div>
         <p><a class="btn" href="/">처음으로</a></p>`,
        500
      );
    }
  },
};

// ── 설정 읽기 ─────────────────────────────────────────────────────────
function config(env) {
  const str = (v) => String(v == null ? "" : v).trim();
  const list = (v) =>
    str(v)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

  return {
    token: str(env.TELEGRAM_BOT_TOKEN),
    geminiKey: str(env.GEMINI_API_KEY),
    groqKey: str(env.GROQ_API_KEY),
    allowedChatIds: list(env.ALLOWED_CHAT_ID),
    setupKey: str(env.SETUP_KEY),
    webhookSecret: str(env.TELEGRAM_WEBHOOK_SECRET),
    geminiModels: unique([str(env.GEMINI_MODEL), ...DEFAULT_GEMINI_MODELS]),
    groqModels: unique([str(env.GROQ_MODEL), ...DEFAULT_GROQ_MODELS]),
    chairModels: unique([str(env.CHAIR_MODEL), str(env.GEMINI_MODEL), ...DEFAULT_GEMINI_MODELS]),
  };
}

function unique(arr) {
  const out = [];
  for (const v of arr) if (v && !out.includes(v)) out.push(v);
  return out;
}

function isAllowed(cfg, chatId) {
  if (!cfg.allowedChatIds.length) return true;
  return cfg.allowedChatIds.includes(String(chatId));
}

// ── 웹훅 수신 ─────────────────────────────────────────────────────────
async function handleWebhook(request, cfg, ctx) {
  if (!cfg.token) return new Response("TELEGRAM_BOT_TOKEN is not set", { status: 500 });

  const expected = cfg.webhookSecret || (await deriveSecret(cfg.token));
  const got = request.headers.get("x-telegram-bot-api-secret-token") || "";
  if (got && got !== expected) return new Response("forbidden: bad secret", { status: 403 });
  if (!got && cfg.webhookSecret) return new Response("forbidden: missing secret", { status: 403 });

  let update = null;
  try {
    update = await request.json();
  } catch (e) {
    return new Response("ok", { status: 200 }); // 텔레그램에는 항상 200
  }

  // 텔레그램이 재전송하지 않도록 바로 응답하고, 회의는 백그라운드에서 돌립니다.
  ctx.waitUntil(runUpdate(update, cfg).catch((err) => console.error("runUpdate", err)));
  return new Response("ok", { status: 200 });
}

async function runUpdate(update, cfg) {
  const msg = update && update.message;
  if (!msg || !msg.chat) return; // 편집된 메시지·채널 글 등은 무시
  if (msg.from && msg.from.is_bot) return; // 다른 봇은 무시

  const chatId = msg.chat.id;
  const text = String(msg.text || "").trim();

  if (!isAllowed(cfg, chatId)) {
    await tgSend(
      cfg,
      chatId,
      `🔒 이 봇은 지정된 사용자만 쓸 수 있어요.\n\n이 chat_id 를 관리자에게 알려 주세요: ${chatId}`
    );
    return;
  }

  if (text.startsWith("/")) {
    await handleCommand(cfg, msg, text);
    return;
  }

  if (!text) {
    await tgSend(cfg, chatId, "지금은 글(텍스트)만 회의에 넣을 수 있어요. 질문을 글로 보내 주세요.");
    return;
  }

  const bot = await getBotInfo(cfg);
  const inGroup = msg.chat.type === "group" || msg.chat.type === "supergroup";

  if (inGroup) {
    const mention = bot && bot.username ? "@" + bot.username.toLowerCase() : "";
    const mentioned = mention ? text.toLowerCase().includes(mention) : false;
    const replyToBot =
      Boolean(bot && bot.id) &&
      Boolean(msg.reply_to_message && msg.reply_to_message.from && msg.reply_to_message.from.id === bot.id);
    // 그룹에서는 부르거나 답장할 때만 반응합니다 (대화 흐름 방해 방지)
    if (!mentioned && !replyToBot) return;
  }

  const question = stripMention(text, bot);

  if (question.length < 2) {
    await tgSend(cfg, chatId, "질문이 비어 있어요. 회의에 넣을 내용을 적어서 보내 주세요.");
    return;
  }
  if (question.length > MAX_QUESTION_CHARS) {
    await tgSend(
      cfg,
      chatId,
      `질문이 너무 길어요(지금 ${question.length}자). ${MAX_QUESTION_CHARS}자 안으로 줄여서 보내 주세요.`
    );
    return;
  }

  await runCouncil(cfg, chatId, question, msg.message_id);
}

// 같은 대화에서 두 회의가 동시에 돌면 메시지가 뒤섞입니다 (인스턴스 단위 임시 잠금).
const busyChats = new Set();

// ── 명령어 ────────────────────────────────────────────────────────────
async function handleCommand(cfg, msg, text) {
  const chatId = msg.chat.id;
  const head = text.split(/\s+/)[0] || "";
  const cmd = head.split("@")[0].toLowerCase();

  if (cmd === "/start") {
    await tgSend(cfg, chatId, START_TEXT);
    return;
  }
  if (cmd === "/help") {
    await tgSend(cfg, chatId, HELP_TEXT);
    return;
  }
  if (cmd === "/myid") {
    const lines = [
      "🆔 이 대화의 chat_id",
      "",
      `chat_id: ${chatId}`,
      `user_id: ${msg.from ? msg.from.id : "알 수 없음"}`,
      `종류: ${msg.chat.type}`,
    ];
    if (msg.chat.title) lines.push(`이름: ${msg.chat.title}`);
    lines.push("");
    lines.push("이 봇을 나만 쓰려면 Cloudflare 의 ALLOWED_CHAT_ID 에 위 chat_id 를 넣어 주세요.");
    await tgSend(cfg, chatId, lines.join("\n"));
    return;
  }
  if (cmd === "/models") {
    const bot = await getBotInfo(cfg);
    const lines = [
      "⚙️ 지금 쓰는 모델",
      "",
      `1️⃣ 제안자 (Gemini): ${cfg.geminiModels[0]}`,
      `2️⃣ 반박자 (Groq): ${cfg.groqModels[0]}`,
      `3️⃣ 의장 (Gemini): ${cfg.chairModels[0]}`,
    ];
    if (cfg.geminiModels.length > 1 || cfg.groqModels.length > 1) {
      lines.push("");
      lines.push("앞 모델이 실패하면 다음 후보로 자동 재시도합니다.");
      lines.push(`Gemini 후보: ${cfg.geminiModels.join(" → ")}`);
      lines.push(`Groq 후보: ${cfg.groqModels.join(" → ")}`);
    }
    if (bot && bot.username) {
      lines.push("");
      lines.push(`바꾸려면 Cloudflare 의 GEMINI_MODEL · GROQ_MODEL · CHAIR_MODEL 값을 고치세요.`);
    }
    await tgSend(cfg, chatId, lines.join("\n"));
    return;
  }
  if (cmd === "/status") {
    const info = await safeWebhookInfo(cfg);
    const lines = ["🔌 연결 상태", ""];
    lines.push(`텔레그램 토큰: ${cfg.token ? "설정됨" : "없음"}`);
    lines.push(`Gemini 키: ${cfg.geminiKey ? "설정됨" : "없음"}`);
    lines.push(`Groq 키: ${cfg.groqKey ? "설정됨" : "없음"}`);
    lines.push(`허용 chat_id: ${cfg.allowedChatIds.length ? cfg.allowedChatIds.join(", ") : "제한 없음"}`);
    lines.push("");
    lines.push(`웹훅: ${info && info.url ? info.url : "연결 안 됨"}`);
    if (info) {
      lines.push(`대기 중 업데이트: ${info.pending_update_count || 0}`);
      if (info.last_error_message) lines.push(`마지막 오류: ${info.last_error_message}`);
    }
    await tgSend(cfg, chatId, lines.join("\n"));
    return;
  }
  if (cmd === "/ping") {
    const t0 = Date.now();
    await tgSend(cfg, chatId, "🏓 pong");
    console.log("ping", Date.now() - t0);
    return;
  }

  await tgSend(cfg, chatId, "모르는 명령어예요. /help 를 보내 보세요.");
}

// ── 회의 진행 ─────────────────────────────────────────────────────────
async function runCouncil(cfg, chatId, question, replyToMessageId) {
  const key = String(chatId);
  if (busyChats.has(key)) {
    await tgSend(cfg, chatId, "⏳ 지금 회의 중이에요. 이번 답이 끝나면 다시 보내 주세요.");
    return;
  }
  busyChats.add(key);
  try {
    await councilSteps(cfg, chatId, question, replyToMessageId);
  } finally {
    busyChats.delete(key);
  }
}

async function councilSteps(cfg, chatId, question, replyToMessageId) {
  const started = Date.now();
  const deadline = started + WORK_BUDGET_MS;

  const stages = [
    { key: 1, label: "제안자", engine: "Gemini", model: cfg.geminiModels[0], state: "todo", seconds: 0 },
    { key: 2, label: "반박자", engine: "Groq", model: cfg.groqModels[0], state: "todo", seconds: 0 },
    { key: 3, label: "의장", engine: "Gemini", model: cfg.chairModels[0], state: "todo", seconds: 0 },
  ];

  const statusId = await tgSend(cfg, chatId, statusText(question, stages, "회의를 시작합니다", started), {
    replyTo: replyToMessageId,
  });
  if (!statusId) return; // 텔레그램에 닿지 않으면 더 진행해도 소용없음

  // ── 1단계: 제안자 ──
  stages[0].state = "run";
  await tgEdit(cfg, chatId, statusId, statusText(question, stages, "1단계 진행 중…", started));
  await tgAction(cfg, chatId, "typing");

  const s1 = await askGemini(cfg, cfg.geminiModels, systemFor(PROMPT.proposer), `질문: ${question}`, {
    maxTokens: 1000,
    timeoutMs: share(deadline, 11000, 15000),
  });

  if (!s1.ok) {
    stages[0].state = "fail";
    await tgEdit(cfg, chatId, statusId, statusText(question, stages, "1단계에서 멈췄습니다", started));
    await tgSend(
      cfg,
      chatId,
      [
        "⚠️ 1단계(제안자·Gemini)를 마치지 못해 회의를 멈췄어요.",
        "",
        s1.error,
        "",
        "확인해 볼 것",
        "• Cloudflare 의 GEMINI_API_KEY 값이 맞는지",
        "• Google AI Studio 에서 키가 살아 있는지",
        "• 무료 사용량 한도를 넘지 않았는지",
      ].join("\n")
    );
    return;
  }

  stages[0].state = "done";
  stages[0].model = s1.model;
  stages[0].seconds = s1.ms / 1000;
  await sendStage(cfg, chatId, 1, stages[0], s1);

  // ── 2단계: 반박자 ──
  stages[1].state = "run";
  await tgEdit(cfg, chatId, statusId, statusText(question, stages, "2단계 진행 중…", started));
  await tgAction(cfg, chatId, "typing");

  const criticInput = [
    "[사용자 질문]",
    question,
    "",
    "[1단계 제안자(Gemini)의 답변]",
    s1.text,
    "",
    "위 제안을 검토해 주세요.",
  ].join("\n");

  const s2 = await askGroq(cfg, cfg.groqModels, systemFor(PROMPT.critic), criticInput, {
    maxTokens: 800,
    timeoutMs: share(deadline, 8000, 10000),
  });

  if (s2.ok) {
    stages[1].state = "done";
    stages[1].model = s2.model;
    stages[1].seconds = s2.ms / 1000;
    await sendStage(cfg, chatId, 2, stages[1], s2);
  } else {
    stages[1].state = "fail";
    await tgSend(
      cfg,
      chatId,
      [
        "⚠️ 2단계(반박자·Groq)를 건너뜁니다. 1단계 의견만으로 결론을 냅니다.",
        "",
        s2.error,
      ].join("\n")
    );
  }

  // ── 3단계: 의장 ──
  stages[2].state = "run";
  await tgEdit(cfg, chatId, statusId, statusText(question, stages, "3단계 진행 중…", started));
  await tgAction(cfg, chatId, "typing");

  const chairInput = [
    "[사용자 질문]",
    question,
    "",
    "[1단계 제안자(Gemini)의 답변]",
    s1.text,
    "",
    "[2단계 반박자(Groq)의 답변]",
    s2.ok ? s2.text : "(이번에는 반박자 의견이 없습니다. 제안자 의견의 약점을 직접 짚어 보완해 주세요.)",
  ].join("\n");

  const s3 = await askGemini(cfg, cfg.chairModels, systemFor(PROMPT.chair), chairInput, {
    maxTokens: 1000,
    timeoutMs: share(deadline, 15000, 600),
  });

  if (s3.ok) {
    stages[2].state = "done";
    stages[2].model = s3.model;
    stages[2].seconds = s3.ms / 1000;
    await sendStage(cfg, chatId, 3, stages[2], s3);
    await tgEdit(cfg, chatId, statusId, statusText(question, stages, "회의를 마쳤습니다", started));
  } else {
    stages[2].state = "fail";
    await tgEdit(cfg, chatId, statusId, statusText(question, stages, "3단계에서 멈췄습니다", started));
    await tgSend(
      cfg,
      chatId,
      ["⚠️ 3단계(의장·Gemini)를 마치지 못했어요. 위 두 의견까지가 이번 회의 결과입니다.", "", s3.error].join(
        "\n"
      )
    );
  }
}

function systemFor(instruction) {
  return `${instruction}\n\n[참고] 오늘 날짜는 ${todayKst()} 입니다.`;
}

function statusText(question, stages, note, started) {
  const icons = { done: "✅", run: "⏳", fail: "⚠️", todo: "⬜" };
  const lines = ["🗣️ AI 회의", `「${clip(question, 90)}」`, ""];
  for (const s of stages) {
    let tail = "";
    if (s.state === "done" && s.seconds) tail = ` · ${s.seconds.toFixed(1)}초`;
    if (s.state === "run") tail = " · 진행 중…";
    if (s.state === "fail") tail = " · 실패";
    lines.push(`${icons[s.state] || "⬜"} ${s.key}단계 ${s.label} · ${s.engine}${tail}`);
  }
  lines.push("");
  const elapsed = Math.max(0, Math.round((Date.now() - started) / 1000));
  lines.push(`${note} (${elapsed}초)`);
  return lines.join("\n");
}

async function sendStage(cfg, chatId, n, stage, result) {
  const icons = { 1: "1️⃣", 2: "2️⃣", 3: "🏛" };
  const title =
    n === 3 ? `${icons[n]} 최종 결론 · 의장(${stage.engine})` : `${icons[n]} ${stage.label} · ${stage.engine}`;
  const head = `${title}\n${result.model} · ${(result.ms / 1000).toFixed(1)}초\n`;
  await tgSend(cfg, chatId, `${head}\n${result.text}`);
}

// ── AI 호출: Gemini ───────────────────────────────────────────────────
async function askGemini(cfg, models, system, userText, opts = {}) {
  if (!cfg.geminiKey) {
    return {
      ok: false,
      error: "GEMINI_API_KEY 가 없어요. Cloudflare → Worker → Settings → Variables and Secrets 에서 추가해 주세요.",
    };
  }

  const errors = [];
  const t0 = Date.now();

  for (const model of models) {
    const gen = {
      maxOutputTokens: opts.maxTokens || 1000,
      temperature: opts.temperature == null ? 0.7 : opts.temperature,
    };
    // Gemini 3·4 계열은 thinkingLevel, 2.5 계열은 thinkingBudget 을 씁니다.
    if (/^gemini-(3|4)/.test(model)) gen.thinkingConfig = { thinkingLevel: "low" };
    else if (/^gemini-2\.5/.test(model)) gen.thinkingConfig = { thinkingBudget: 0 };

    const body = {
      system_instruction: { parts: [{ text: system }] },
      contents: [{ role: "user", parts: [{ text: userText }] }],
      generationConfig: gen,
    };

    try {
      let res = await postJson(`${GEMINI_ENDPOINT}/${encodeURIComponent(model)}:generateContent`, {
        headers: { "x-goog-api-key": cfg.geminiKey },
        body,
        timeoutMs: opts.timeoutMs,
      });

      // thinking 설정을 모르는 모델이면 설정을 빼고 한 번 더
      if (!res.ok && res.status === 400 && /thinking/i.test(res.text || "")) {
        delete gen.thinkingConfig;
        res = await postJson(`${GEMINI_ENDPOINT}/${encodeURIComponent(model)}:generateContent`, {
          headers: { "x-goog-api-key": cfg.geminiKey },
          body,
          timeoutMs: opts.timeoutMs,
        });
      }

      if (!res.ok) throw new Error(geminiErrorText(res));

      const text = geminiText(res.json);
      if (!text) throw new Error("빈 응답(안전 필터에 걸렸거나 출력 토큰이 부족)");

      return { ok: true, text, model, ms: Date.now() - t0 };
    } catch (err) {
      errors.push(`${model}: ${err && err.message ? err.message : err}`);
    }
  }

  return { ok: false, error: errors.join("\n") };
}

function geminiText(data) {
  const cand = data && data.candidates && data.candidates[0];
  if (!cand || !cand.content || !Array.isArray(cand.content.parts)) return "";
  return cand.content.parts
    .filter((p) => p && typeof p.text === "string" && p.thought !== true)
    .map((p) => p.text)
    .join("")
    .trim();
}

function geminiErrorText(res) {
  const detail = (res.json && res.json.error && res.json.error.message) || String(res.text || "").slice(0, 240);
  const s = res.status;
  // 구글은 잘못된 키도 400 으로 돌려줍니다.
  if (/API_KEY_INVALID|API key not valid|API key expired|API_KEY_EXPIRED/i.test(detail))
    return "Gemini 키가 올바르지 않아요. Google AI Studio 에서 키를 다시 복사해 넣어 주세요.";
  if (/PERMISSION_DENIED|is not enabled|has not been used/i.test(detail))
    return `이 키로는 그 모델을 쓸 수 없어요. Google AI Studio 에서 API 사용 설정을 확인해 주세요. ${detail}`;
  if (s === 400) return `Gemini 요청 오류(400): ${detail}`;
  if (s === 401 || s === 403)
    return "Gemini 키가 거부되었어요(401/403). Google AI Studio 에서 키를 다시 확인해 주세요.";
  if (s === 404) return `Gemini 모델을 찾을 수 없어요(404). 모델명을 확인해 주세요. ${detail}`;
  if (s === 429) return "Gemini 무료 사용량 한도를 넘었어요(429). 잠시 뒤 또는 내일 다시 시도해 주세요.";
  if (s >= 500) return `Gemini 쪽 일시 오류(${s}). 잠시 뒤 다시 시도해 주세요.`;
  return `Gemini 오류(${s}): ${detail}`;
}

// ── AI 호출: Groq ─────────────────────────────────────────────────────
async function askGroq(cfg, models, system, userText, opts = {}) {
  if (!cfg.groqKey) {
    return {
      ok: false,
      error: "GROQ_API_KEY 가 없어요. Cloudflare → Worker → Settings → Variables and Secrets 에서 추가해 주세요.",
    };
  }

  const errors = [];
  const t0 = Date.now();

  for (const model of models) {
    const body = {
      model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: userText },
      ],
      temperature: 0.6,
    };

    // gpt-oss·qwen3 계열은 새 토큰 필드와 reasoning_effort 를 씁니다.
    const reasoningModel = /gpt-oss|qwen/i.test(model);
    if (reasoningModel) {
      body.max_completion_tokens = opts.maxTokens || 900;
      body.reasoning_effort = "low";
    } else {
      body.max_tokens = opts.maxTokens || 900;
    }

    try {
      let res = await postJson(GROQ_ENDPOINT, {
        headers: { authorization: `Bearer ${cfg.groqKey}` },
        body,
        timeoutMs: opts.timeoutMs,
      });

      // 파라미터를 모르는 모델이면 하나씩 빼고 재시도
      if (!res.ok && res.status === 400) {
        const msg = String(res.text || "");
        let retried = false;
        if (/reasoning_effort/i.test(msg) && body.reasoning_effort) {
          delete body.reasoning_effort;
          retried = true;
        }
        if (/max_completion_tokens/i.test(msg) && body.max_completion_tokens) {
          delete body.max_completion_tokens;
          body.max_tokens = opts.maxTokens || 900;
          retried = true;
        }
        if (/max_tokens/i.test(msg) && body.max_tokens && reasoningModel) {
          delete body.max_tokens;
          body.max_completion_tokens = opts.maxTokens || 900;
          retried = true;
        }
        if (retried) {
          res = await postJson(GROQ_ENDPOINT, {
            headers: { authorization: `Bearer ${cfg.groqKey}` },
            body,
            timeoutMs: opts.timeoutMs,
          });
        }
      }

      if (!res.ok) throw new Error(groqErrorText(res));

      const text = groqText(res.json);
      if (!text) throw new Error("빈 응답(모델이 답을 만들지 못했습니다)");

      return { ok: true, text, model, ms: Date.now() - t0 };
    } catch (err) {
      errors.push(`${model}: ${err && err.message ? err.message : err}`);
    }
  }

  return { ok: false, error: errors.join("\n") };
}

function groqText(data) {
  const choice = data && data.choices && data.choices[0];
  const content = choice && choice.message && choice.message.content;
  return typeof content === "string" ? content.trim() : "";
}

function groqErrorText(res) {
  const detail =
    (res.json && res.json.error && (res.json.error.message || res.json.error.code)) ||
    String(res.text || "").slice(0, 240);
  const s = res.status;
  if (s === 400) return `Groq 요청 오류(400): ${detail}`;
  if (s === 401 || s === 403) return "Groq 키가 거부되었어요(401/403). console.groq.com 에서 키를 확인해 주세요.";
  if (s === 404) return `Groq 모델을 쓸 수 없어요(404). 모델명이 단종되었을 수 있습니다. ${detail}`;
  if (s === 429) return "Groq 무료 한도를 넘었어요(429). 잠시 뒤 다시 시도해 주세요.";
  if (s >= 500) return `Groq 쪽 일시 오류(${s}). 잠시 뒤 다시 시도해 주세요.`;
  return `Groq 오류(${s}): ${detail}`;
}

// ── HTTP / 시간 유틸 ──────────────────────────────────────────────────
async function postJson(url, { headers, body, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(2500, timeoutMs || 20000));
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...(headers || {}) },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch (e) {
      parsed = null;
    }
    return { ok: res.ok, status: res.status, json: parsed, text };
  } catch (err) {
    if (err && (err.name === "AbortError" || /aborted/i.test(String(err.message)))) {
      throw new Error("응답이 너무 늦어 그만 기다렸습니다(시간 초과)");
    }
    throw new Error(`연결 실패: ${(err && err.message) || err}`);
  } finally {
    clearTimeout(timer);
  }
}

// 남은 시간 안에서 이번 단계에 쓸 수 있는 최대 시간
function share(deadline, maxMs, reserveMs) {
  const left = deadline - Date.now() - reserveMs;
  return Math.max(5000, Math.min(maxMs, left));
}

// ── 텔레그램 API ──────────────────────────────────────────────────────
async function tgCall(cfg, method, payload) {
  if (!cfg.token) throw new Error("TELEGRAM_BOT_TOKEN 이 설정되지 않았어요.");

  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(`${TELEGRAM_API}/bot${cfg.token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload || {}),
    });
    const data = await res.json().catch(() => null);

    if (data && data.ok) return data.result;

    const retryAfter = data && data.parameters && data.parameters.retry_after;
    if (data && data.error_code === 429 && retryAfter) {
      await sleep(Math.min(Number(retryAfter) || 1, 5) * 1000 + 300);
      continue;
    }
    throw new Error((data && data.description) || `telegram http ${res.status}`);
  }
  throw new Error("telegram 429 (재시도 한도 초과)");
}

async function tgSend(cfg, chatId, text, opts = {}) {
  const chunks = splitForTelegram(text, TG_TEXT_LIMIT);
  let firstId = null;

  for (let i = 0; i < chunks.length; i++) {
    const plain = chunks[i];
    const payload = {
      chat_id: chatId,
      link_preview_options: { is_disabled: true },
      disable_notification: Boolean(opts.silent),
    };
    if (i === 0 && opts.replyTo) {
      payload.reply_parameters = { message_id: opts.replyTo, allow_sending_without_reply: true };
    }

    const sent = await sendChunk(cfg, payload, plain);
    if (i === 0 && sent) firstId = sent.message_id;
    if (i < chunks.length - 1) await sleep(400);
  }
  return firstId;
}

async function sendChunk(cfg, payload, plain) {
  try {
    return await tgCall(cfg, "sendMessage", { ...payload, text: toTelegramHtml(plain), parse_mode: "HTML" });
  } catch (err) {
    if (isParseError(err)) {
      try {
        return await tgCall(cfg, "sendMessage", { ...payload, text: plain });
      } catch (err2) {
        console.error("sendChunk plain", err2);
        return null;
      }
    }
    console.error("sendChunk", err);
    return null;
  }
}

async function tgEdit(cfg, chatId, messageId, text) {
  if (!messageId) return;
  try {
    await tgCall(cfg, "editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text: toTelegramHtml(text),
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
    });
  } catch (err) {
    if (/not modified/i.test(String(err.message))) return;
    if (isParseError(err)) {
      try {
        await tgCall(cfg, "editMessageText", { chat_id: chatId, message_id: messageId, text });
      } catch (err2) {
        console.error("tgEdit plain", err2);
      }
      return;
    }
    console.error("tgEdit", err);
  }
}

async function tgAction(cfg, chatId, action) {
  try {
    await tgCall(cfg, "sendChatAction", { chat_id: chatId, action });
  } catch (err) {
    /* 타이핑 표시는 실패해도 괜찮습니다 */
  }
}

async function getBotInfo(cfg) {
  if (!cfg.token) return null;
  if (botCache.token === cfg.token) return botCache.info;
  try {
    const me = await tgCall(cfg, "getMe", {});
    botCache.token = cfg.token;
    botCache.info = me;
    return me;
  } catch (err) {
    return null;
  }
}
const botCache = { token: "", info: null };

async function safeWebhookInfo(cfg) {
  if (!cfg.token) return null;
  try {
    return await tgCall(cfg, "getWebhookInfo", {});
  } catch (err) {
    return null;
  }
}

function stripMention(text, bot) {
  let out = text;
  if (bot && bot.username) {
    out = out.replace(new RegExp("@" + escapeRegex(bot.username), "gi"), " ");
  }
  return out.replace(/\s+/g, " ").trim();
}

function isParseError(err) {
  const m = String((err && err.message) || "");
  return /can't parse entities|unsupported start tag|can't find end tag|unclosed|entity/i.test(m);
}

// ── 텍스트 가공 ───────────────────────────────────────────────────────
function splitForTelegram(input, limit) {
  const text = String(input == null ? "" : input);
  const chars = Array.from(text);
  if (chars.length <= limit) return [text];

  const chunks = [];
  let start = 0;
  while (start < chars.length) {
    let end = Math.min(start + limit, chars.length);
    if (end < chars.length) {
      const min = start + Math.floor(limit * 0.5);
      let cut = -1;
      for (let i = end - 1; i >= min; i--) {
        if (chars[i] === "\n") {
          cut = i;
          break;
        }
      }
      if (cut === -1) {
        for (let i = end - 1; i >= min; i--) {
          if (chars[i] === " ") {
            cut = i;
            break;
          }
        }
      }
      if (cut !== -1) end = cut + 1;
    }
    const piece = chars.slice(start, end).join("").trim();
    if (piece) chunks.push(piece);
    start = end;
  }
  return chunks.length ? chunks : [text];
}

function toTelegramHtml(text) {
  let out = escapeHtml(String(text == null ? "" : text));

  // ```코드블록``` → <pre>
  out = out.replace(/```[a-zA-Z0-9]*\n?([\s\S]*?)```/g, (m, code) => `<pre>${code.replace(/\n$/, "")}</pre>`);
  // `인라인` → <code>
  out = out.replace(/`([^`\n]+)`/g, "<code>$1</code>");
  // **굵게** → <b>
  out = out.replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>");
  // # 제목 → 굵게
  out = out.replace(/^#{1,6}\s*(.+)$/gm, "<b>$1</b>");
  return out;
}

function escapeHtml(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function clip(s, n) {
  const chars = Array.from(String(s || ""));
  return chars.length <= n ? chars.join("") : chars.slice(0, n).join("") + "…";
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function todayKst() {
  try {
    return new Intl.DateTimeFormat("ko-KR", {
      timeZone: "Asia/Seoul",
      year: "numeric",
      month: "long",
      day: "numeric",
      weekday: "short",
    }).format(new Date());
  } catch (e) {
    return new Date().toISOString().slice(0, 10);
  }
}

async function deriveSecret(token) {
  const data = new TextEncoder().encode("tg-council:" + token);
  const digest = await crypto.subtle.digest("SHA-256", data);
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (const b of bytes) hex += b.toString(16).padStart(2, "0");
  return hex.slice(0, 48);
}

// ── 웹 화면: 상태 페이지 ──────────────────────────────────────────────
async function renderHome(cfg, url) {
  const info = await safeWebhookInfo(cfg);
  const webhookUrl = info && info.url ? info.url : "";
  const origin = url.origin;

  const row = (label, value, state) =>
    `<div class="row"><span>${escapeHtml(label)}</span><b class="${state || ""}">${escapeHtml(value)}</b></div>`;

  const body = [
    `<h1>🤖 AI 회의 봇</h1>`,
    `<p class="muted">텔레그램 봇 하나로 3단계 회의를 돌립니다.</p>`,

    `<h2>설정 확인</h2><div class="card">`,
    row("텔레그램 토큰", cfg.token ? "설정됨 " + maskToken(cfg.token) : "없음", cfg.token ? "ok" : "bad"),
    row("Gemini 키", cfg.geminiKey ? "설정됨" : "없음", cfg.geminiKey ? "ok" : "bad"),
    row("Groq 키", cfg.groqKey ? "설정됨" : "없음", cfg.groqKey ? "ok" : "bad"),
    row("허용 chat_id", cfg.allowedChatIds.length ? cfg.allowedChatIds.join(", ") : "제한 없음", ""),
    row("제안자 모델", cfg.geminiModels[0], ""),
    row("반박자 모델", cfg.groqModels[0], ""),
    row("의장 모델", cfg.chairModels[0], ""),
    `</div>`,

    `<h2>웹훅 연결</h2><div class="card">`,
    row("웹훅 주소", webhookUrl || "연결 안 됨", webhookUrl ? "ok" : "bad"),
    row("대기 중 업데이트", String((info && info.pending_update_count) || 0), ""),
    row("마지막 오류", (info && info.last_error_message) || "없음", info && info.last_error_message ? "bad" : ""),
    `</div>`,

    `<p><a class="btn" href="?setup=1">웹훅 연결하기</a>`,
    `<a class="btn ghost" href="?setup=unset">연결 해제</a>`,
    `<a class="btn ghost" href="/">새로고침</a></p>`,

    `<h2>쓰는 순서</h2><div class="card">`,
    `<div class="row"><span>1</span><span>위의 <b>웹훅 연결하기</b>를 누릅니다</span></div>`,
    `<div class="row"><span>2</span><span>텔레그램에서 봇을 열고 /start</span></div>`,
    `<div class="row"><span>3</span><span>질문을 보내면 3단계 회의가 시작됩니다</span></div>`,
    `</div>`,

    `<p class="muted">이 주소는 <code>${escapeHtml(origin)}</code> 입니다. 봇 토큰은 화면에 표시하지 않습니다.</p>`,
  ].join("\n");

  return htmlPage("AI 회의 봇", body);
}

async function renderSetup(cfg, url, action) {
  if (!cfg.token) {
    return htmlPage(
      "설정",
      `<h1>토큰이 없어요</h1><div class="card">TELEGRAM_BOT_TOKEN 을 먼저 넣어 주세요.</div>`,
      500
    );
  }

  const before = await safeWebhookInfo(cfg);
  const currentUrl = (before && before.url) || "";
  const thisHost = hostOf(url.origin);
  const currentHost = hostOf(currentUrl);
  const keyParam = url.searchParams.get("key");
  const keyOk = cfg.setupKey ? keyParam === cfg.setupKey : null;

  // 남의 웹훅을 이 주소로 바꿔치기하지 못하게 막습니다.
  const allowed = keyOk === true || !currentUrl || (currentHost && currentHost === thisHost);
  if (!allowed) {
    return htmlPage(
      "설정",
      `<h1>이미 다른 곳에 연결되어 있어요</h1>
       <div class="card">
         <div class="row"><span>현재 웹훅</span><b>${escapeHtml(currentUrl)}</b></div>
       </div>
       <p class="muted">엉뚱한 곳으로 연결되는 것을 막기 위해 잠갔습니다. 바꾸려면 Cloudflare 에 SETUP_KEY 를 넣고 <code>?setup=1&amp;key=값</code> 으로 다시 열어 주세요.</p>
       <p><a class="btn ghost" href="/">상태로 돌아가기</a></p>`,
      403
    );
  }

  if (action === "unset" || action === "0" || action === "off") {
    try {
      await tgCall(cfg, "deleteWebhook", { drop_pending_updates: true });
    } catch (err) {
      return htmlPage("설정", `<h1>해제 실패</h1><div class="card">${escapeHtml(err.message)}</div>`, 500);
    }
    return htmlPage(
      "설정",
      `<h1>웹훅을 끊었어요</h1><div class="card">이제 봇은 메시지에 답하지 않습니다. 다시 쓰려면 '웹훅 연결하기'를 누르세요.</div><p><a class="btn" href="/">상태 보기</a></p>`
    );
  }

  const secret = cfg.webhookSecret || (await deriveSecret(cfg.token));
  const target = `${url.origin}/webhook`;

  try {
    await tgCall(cfg, "setWebhook", {
      url: target,
      secret_token: secret,
      allowed_updates: ["message"],
      drop_pending_updates: false,
      max_connections: 40,
    });
  } catch (err) {
    return htmlPage(
      "설정",
      `<h1>연결하지 못했어요</h1>
       <div class="card"><code>${escapeHtml(err.message)}</code></div>
       <p class="muted">Worker 주소가 https 인지, 토큰이 맞는지 확인해 주세요.</p>
       <p><a class="btn" href="/">상태로 돌아가기</a></p>`,
      500
    );
  }

  const after = await safeWebhookInfo(cfg);
  const isSet = Boolean(after && after.url);

  return htmlPage(
    "설정 완료",
    `<h1>${isSet ? "✅ 웹훅을 연결했어요" : "⚠️ 연결 결과를 확인하지 못했어요"}</h1>
     <div class="card">
       <div class="row"><span>웹훅 주소</span><b class="${isSet ? "ok" : "bad"}">${escapeHtml((after && after.url) || target)}</b></div>
       <div class="row"><span>대기 중 업데이트</span><b>${(after && after.pending_update_count) || 0}</b></div>
     </div>
     <h2>이제 이렇게 하세요</h2>
     <div class="card">
       <div class="row"><span>1</span><span>텔레그램에서 내 봇을 엽니다</span></div>
       <div class="row"><span>2</span><span><b>/start</b> 를 보냅니다</span></div>
       <div class="row"><span>3</span><span>궁금한 것을 메시지로 보냅니다 (20~40초)</span></div>
     </div>
     <p><a class="btn" href="/">상태 보기</a></p>`
  );
}

function htmlPage(title, body, status) {
  const doc = `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { margin: 0 auto; padding: 28px 16px 56px; max-width: 640px; background: #f5f6f8; color: #14161a;
         font-family: -apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", "Malgun Gothic", sans-serif; line-height: 1.6; }
  h1 { font-size: 1.3rem; margin: 0 0 6px; }
  h2 { font-size: .82rem; letter-spacing: .02em; margin: 24px 0 6px; color: #6b7280; }
  .card { background: #fff; border: 1px solid #e4e6eb; border-radius: 14px; padding: 6px 14px; }
  .row { display: flex; justify-content: space-between; gap: 14px; padding: 9px 0; font-size: .94rem;
         border-bottom: 1px solid rgba(128,128,128,.14); }
  .row:last-child { border-bottom: 0; }
  .row b { font-weight: 600; text-align: right; word-break: break-all; }
  .muted { color: #6b7280; font-size: .86rem; }
  .ok { color: #0a7d33; } .bad { color: #b42318; }
  .btn { display: inline-block; margin: 14px 8px 0 0; padding: 12px 18px; border-radius: 12px;
         background: #2563eb; color: #fff; text-decoration: none; font-weight: 600; }
  .btn.ghost { background: transparent; color: inherit; border: 1px solid #9aa1ab; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .84rem; word-break: break-all; }
  @media (prefers-color-scheme: dark) {
    body { background: #0f1114; color: #e7e9ec; }
    .card { background: #191b20; border-color: #2a2d35; }
    h2 { color: #9aa1ab; }
  }
</style>
</head>
<body>
${body}
</body>
</html>`;
  return new Response(doc, {
    status: status || 200,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function hostOf(u) {
  try {
    return new URL(u).host;
  } catch (e) {
    return "";
  }
}

function maskToken(token) {
  const t = String(token);
  const i = t.indexOf(":");
  if (i > 0) return `${t.slice(0, i)}:••••${t.slice(-4)}`;
  return `••••${t.slice(-4)}`;
}
