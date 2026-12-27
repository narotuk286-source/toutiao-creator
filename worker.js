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
  return [
    err.message ? "上游错误：" + String(err.message).slice(0, 300) : "",
    "HTTP：" + status,
    "模型：" + (result?.model || "unknown"),
    "供应商：" + (result?.provider || metadata.provider_name || "未提供"),
    "错误类型：" + (metadata.error_type || "未提供"),
    "供应商错误码：" + (metadata.provider_code || "未提供"),
    "finish_reason：" + (choice?.finish_reason || "not_returned"),
    retryAfter ? "Retry-After：" + retryAfter + " 秒" : "",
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

    // 免费优先模式：每次生成只请求用户明确选择的一个免费模型。
    // 不自动fallback、不自动重试，避免一次操作消耗多次免费请求额度。
    const freeModels = [
      "nvidia/nemotron-3.5-lightning:free",
      "z-ai/glm-5.3:free",
      "prime-intellect/intellect-4:free",
      "recursive/flint-v1.1:free",
    ];
    const model = freeModels.includes(body.model)
      ? body.model
      : freeModels[0];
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
            model,
            messages: body.messages,
            temperature: 0.7,
            max_tokens: 5000,
            stream: false,
          }),
          signal: AbortSignal.timeout(20000),
        });

        const retryAfter = upstream.headers.get("Retry-After");
        const raw = await upstream.text();
        let result;
        try {
          result = JSON.parse(raw);
        } catch {
          failures.push(model + "：HTTP " + upstream.status + "，返回内容不是有效 JSON");
          continue;
        }

        const choice = result?.choices?.[0];
        const content = extractText(choice?.message);
        const hasError = !upstream.ok || Boolean(result?.error) || Boolean(choice?.error);

        if (!hasError && content && choice?.finish_reason !== "length") {
          return json({
            success: true,
            model: result.model || model,
            provider: result.provider || null,
            content,
            finish_reason: choice?.finish_reason || null,
            attempts: 1,
            routing: "单模型免费模式；不自动fallback、不自动重试",
          });
        }

        failures.push(model + "：\n" + safeDetail(
          result?.error ? result : (choice?.error ? { ...result, error: choice.error } : result),
          upstream.status,
          retryAfter
        ));

        // length 即使有部分文本也视为截断，避免把不完整文章交给前端。
      } catch (error) {
        const message = error?.name === "TimeoutError" || error?.name === "AbortError"
          ? "请求超时（20 秒）"
          : String(error?.message || error).slice(0, 250);
        failures.push(model + "：网络/请求异常：" + message);
      }
    }

    return json({
      success: false,
      error: "所选免费模型暂时无法生成完整文章",
      details: failures.join("\n\n") +
        "\n\n本次只请求了 1 个免费模型，没有自动切换或重试；未调用付费模型。你可以稍后重试，或在页面中手动选择另一个免费模型。",
      attempted_models: [model],
    }, 502);
  },
};
