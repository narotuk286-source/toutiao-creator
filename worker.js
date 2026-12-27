const corsHeaders = {
  "Access-Control-Allow-Origin": "https://narotuk286-source.github.io",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-App-Password",
};

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, ...extraHeaders, "Content-Type": "application/json; charset=utf-8" },
  });
}

function extractText(message) {
  if (!message) return "";
  const content = message.content;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part.text === "string") return part.text;
      return "";
    }).join("\n").trim();
  }
  if (typeof message.output_text === "string") return message.output_text.trim();
  return "";
}

function safeDetail(result, status, retryAfter) {
  const err = result?.error || {};
  const metadata = err.metadata || {};
  const choice = result?.choices?.[0];
  const details = [
    err.message ? "上游错误：" + String(err.message).slice(0, 400) : "",
    "HTTP：" + status,
    "模型：" + (result?.model || "unknown"),
    "供应商：" + (result?.provider || metadata.provider_name || "未提供"),
    "错误类型：" + (metadata.error_type || "未提供"),
    "供应商错误码：" + (metadata.provider_code || "未提供"),
    "限流来源：" + (metadata.limit_source || "未提供"),
    "finish_reason：" + (choice?.finish_reason || "not_returned"),
    retryAfter ? "Retry-After：" + retryAfter + " 秒" : "",
    !choice ? "没有返回 choices 数据。" : "",
    choice && !extractText(choice.message) ? "模型返回了空正文。" : "",
  ];
  return details.filter(Boolean).join("\n");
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

    // 所有候选项均为 OpenRouter 免费模型（模型 ID 均以 :free 结尾）。
    // OpenRouter 会按顺序自动切换；不会回退到付费模型。
    const modelChain = [
      "nvidia/nemotron-3.5-lightning:free",
      "prime-intellect/intellect-4:free",
      "recursive/flint-v1.1:free",
      "z-ai/glm-5.3:free",
    ];

    try {
      const upstream = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${env.OPENROUTER_API_KEY}`,
          "Content-Type": "application/json",
          "HTTP-Referer": "https://narotuk286-source.github.io",
          "X-Title": "Toutiao Creator",
        },
        body: JSON.stringify({
          model: modelChain[0],
          models: modelChain.slice(1),
          messages: body.messages,
          temperature: 0.7,
          max_tokens: 4000,
          stream: false,
        }),
        signal: AbortSignal.timeout(90000),
      });

      const retryAfter = upstream.headers.get("Retry-After");
      const raw = await upstream.text();
      let result;
      try {
        result = JSON.parse(raw);
      } catch {
        return json({
          success: false,
          error: "OpenRouter 返回格式异常",
          details: "HTTP：" + upstream.status + "\n响应片段：" + raw.slice(0, 300),
        }, 502);
      }

      if (!upstream.ok || result?.error) {
        const status = Number(result?.error?.code || upstream.status || 502);
        return json({
          success: false,
          error: "免费模型暂时无法完成请求",
          details: safeDetail(result, status, retryAfter),
          model_chain: modelChain,
        }, status >= 400 && status < 600 ? status : 502);
      }

      const choice = result?.choices?.[0];
      const content = extractText(choice?.message);
      if (!content) {
        return json({
          success: false,
          error: "免费模型路由已响应，但没有返回文章正文",
          details: safeDetail(result, upstream.status, retryAfter),
          model: result?.model || "unknown",
        }, 502);
      }

      return json({
        success: true,
        model: result.model || "unknown",
        provider: result.provider || null,
        content,
        finish_reason: choice?.finish_reason || null,
        routing: "OpenRouter免费模型自动切换",
      });
    } catch (error) {
      const message = error?.name === "TimeoutError" || error?.name === "AbortError"
        ? "请求 OpenRouter 超时（90 秒）。"
        : "请求 OpenRouter 时发生网络错误：" + String(error?.message || error).slice(0, 300);
      return json({ success: false, error: "AI 服务暂时不可用", details: message }, 502);
    }
  },
};
