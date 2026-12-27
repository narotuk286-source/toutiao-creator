const corsHeaders = {
  "Access-Control-Allow-Origin": "https://narotuk286-source.github.io",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-App-Password",
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" },
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function extractText(message) {
  if (!message) return "";
  const content = message.content;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part.text === "string") return part.text;
        return "";
      })
      .join("\n")
      .trim();
  }
  if (typeof message.output_text === "string") return message.output_text.trim();
  return "";
}

function safeDetail(result, status) {
  const err = result?.error?.message || result?.message || "";
  const choice = result?.choices?.[0];
  const finish = choice?.finish_reason || "not_returned";
  const refusal = choice?.message?.refusal;
  return [
    err ? "上游错误：" + String(err).slice(0, 500) : "",
    "HTTP：" + status,
    "模型：" + (result?.model || "unknown"),
    "finish_reason：" + finish,
    refusal ? "拒绝原因：" + String(refusal).slice(0, 300) : "",
    !choice ? "没有返回 choices 数据。" : "",
    choice && !extractText(choice.message) ? "模型返回了空正文。" : "",
  ].filter(Boolean).join("\n");
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

    if (url.pathname === "/health" && request.method === "GET") {
      return json({ success: true, service: "toutiao-creator-api", status: "online" });
    }

    if (url.pathname === "/api/check" && request.method === "GET") {
      const password = request.headers.get("X-App-Password");
      if (!env.APP_PASSWORD || password !== env.APP_PASSWORD) {
        return json({ success: false, error: "密码验证失败" }, 401);
      }
      return json({ success: true, authenticated: true, service: "toutiao-creator-api" });
    }

    if (url.pathname !== "/api/generate") return json({ error: "Not Found" }, 404);
    if (request.method !== "POST") return json({ error: "Method Not Allowed" }, 405);

    const password = request.headers.get("X-App-Password");
    if (!env.APP_PASSWORD || password !== env.APP_PASSWORD) {
      return json({ error: "密码验证失败" }, 401);
    }
    if (!env.OPENROUTER_API_KEY) return json({ error: "OpenRouter API Key 未配置" }, 500);

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "请求不是有效的 JSON" }, 400);
    }
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      return json({ error: "缺少有效的 messages 参数" }, 400);
    }

    const attempts = 1;
    let lastFailure = "模型暂时没有返回可用内容。";

    for (let attempt = 1; attempt <= attempts; attempt++) {
      let upstream;
      let result;
      try {
        upstream = await fetch("https://openrouter.ai/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${env.OPENROUTER_API_KEY}`,
            "Content-Type": "application/json",
            "HTTP-Referer": "https://narotuk286-source.github.io",
            "X-Title": "Toutiao Creator",
          },
          body: JSON.stringify({
            model: "z-ai/glm-5.3:free",
            messages: body.messages,
            temperature: 0.7,
            max_tokens: 5000,
            reasoning: { effort: "low" },
          }),
          signal: AbortSignal.timeout(45000),
        });

        const raw = await upstream.text();
        try { result = JSON.parse(raw); }
        catch {
          lastFailure = "OpenRouter 返回的不是 JSON。HTTP " + upstream.status + "；响应片段：" + raw.slice(0, 300);
          if (attempt < attempts) { await sleep(900); continue; }
          return json({ error: "AI 服务返回格式异常", details: lastFailure }, 502);
        }

        if (!upstream.ok) {
          lastFailure = safeDetail(result, upstream.status);
          if ((upstream.status === 429 || upstream.status >= 500) && attempt < attempts) {
            await sleep(1200);
            continue;
          }
          return json({ error: "OpenRouter 请求失败", details: lastFailure }, upstream.status >= 400 && upstream.status < 600 ? upstream.status : 502);
        }

        const choice = result?.choices?.[0];
        const content = extractText(choice?.message);
        if (content) {
          return json({
            success: true,
            model: result.model || "openrouter/free",
            content,
            finish_reason: choice?.finish_reason || null,
            attempts: attempt,
          });
        }

        lastFailure = safeDetail(result, upstream.status);
        if (attempt < attempts) { await sleep(900); continue; }
      } catch (error) {
        lastFailure = error?.name === "TimeoutError" || error?.name === "AbortError"
          ? "请求 OpenRouter 超时（45 秒）。"
          : "请求 OpenRouter 时发生网络错误：" + String(error?.message || error).slice(0, 300);
        if (attempt < attempts) { await sleep(900); continue; }
      }
    }

    return json({
      success: false,
      error: "模型连续尝试后仍未返回文章正文",
      details: lastFailure + "\n已尝试次数：1。为节省免费额度，本版本不自动重复请求。",
    }, 502);
  },
};
