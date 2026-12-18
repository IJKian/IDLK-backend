const BASE = (env) => env.PESAPAL_BASE_URL;

const cors = (env) => ({
  "Access-Control-Allow-Origin": env.CORS_ORIGIN || "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
});

const json = (data, env, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { ...cors(env), "Content-Type": "application/json" },
  });

let cachedIpnId = null;

async function getToken(env) {
  const res = await fetch(`${BASE(env)}/api/Auth/RequestToken`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      consumer_key: env.PESAPAL_CONSUMER_KEY,
      consumer_secret: env.PESAPAL_CONSUMER_SECRET,
    }),
  });
  const data = await res.json();
  if (!data.token) throw new Error("Auth failed: " + JSON.stringify(data));
  return data.token;
}

async function registerIpn(env, ipnUrl) {
  const token = await getToken(env);
  const res = await fetch(`${BASE(env)}/api/URLSetup/RegisterIPN`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ url: ipnUrl, ipn_notification_type: "POST" }),
  });
  const data = await res.json();
  if (!data.ipn_id) throw new Error("IPN registration failed: " + JSON.stringify(data));
  return data.ipn_id;
}

async function submitOrder(env, order, notificationId) {
  const token = await getToken(env);
  const res = await fetch(`${BASE(env)}/api/Transactions/SubmitOrderRequest`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      id: order.reference,
      currency: "KES",
      amount: order.amount,
      description: "IDLK Donation",
      callback_url: order.callbackUrl,
      notification_id: notificationId,
      redirect_mode: "TOP_WINDOW",
      billing_address: {
        email_address: order.email,
        first_name: order.firstName,
        last_name: order.lastName,
        country_code: "KE",
      },
    }),
  });
  return res.json();
}

async function getStatus(env, orderTrackingId) {
  const token = await getToken(env);
  const res = await fetch(
    `${BASE(env)}/api/Transactions/GetTransactionStatus?orderTrackingId=${orderTrackingId}`,
    { headers: { Accept: "application/json", Authorization: `Bearer ${token}` } }
  );
  return res.json();
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: cors(env) });
    }

    try {
      // ---------- CREATE PAYMENT ----------
      if (url.pathname === "/api/create-payment" && request.method === "POST") {
        const body = await request.json();
        const ipnUrl = `${url.origin}/api/ipn`;
        if (!cachedIpnId) {
  cachedIpnId = await registerIpn(env, ipnUrl);
}
const ipnId = cachedIpnId;
        const order = await submitOrder(env, body, ipnId);

        if (!order.redirect_url) {
          console.error("SubmitOrder failed:", JSON.stringify(order));
          return json({ error: "SubmitOrder failed", detail: order }, env, 502);
        }

        return json(
          { redirect_url: order.redirect_url, orderTrackingId: order.order_tracking_id },
          env
        );
      }

      // ---------- IPN ----------
      if (url.pathname === "/api/ipn") {
        console.log("IPN raw URL:", url.href);
        console.log("IPN method:", request.method);
        console.log("IPN content-type:", request.headers.get("content-type"));

        let payload = {};
        if (request.method === "POST") {
          const contentType = request.headers.get("content-type") || "";
          if (contentType.includes("application/json")) {
            payload = await request.json().catch(() => ({}));
          } else if (contentType.includes("application/x-www-form-urlencoded")) {
            const text = await request.text();
            payload = Object.fromEntries(new URLSearchParams(text));
          } else {
            payload = Object.fromEntries(url.searchParams);
          }
        } else {
          payload = Object.fromEntries(url.searchParams);
        }

        console.log("IPN parsed payload:", payload);

        const trackingId =
          payload.OrderTrackingId || payload.pesapal_transaction_tracking_id;
        const merchantRef =
          payload.OrderMerchantReference || payload.pesapal_merchant_reference;

        if (!trackingId) {
          console.warn("IPN ping or missing tracking id (returning 200):", payload);
          return json({ status: "200", message: "IPN ping acknowledged" }, env);
        }

        const status = await getStatus(env, trackingId);
        console.log("IPN verified:", merchantRef, status.payment_status_description);

        return json({ status: "200", message: "IPN received" }, env);
      }

      // ---------- STATUS ----------
      if (url.pathname === "/api/status" && request.method === "GET") {
        const id = url.searchParams.get("orderTrackingId");
        if (!id) return json({ error: "orderTrackingId required" }, env, 400);
        const status = await getStatus(env, id);
        return json(status, env);
      }

      // ---------- CALLBACK PAGE ----------
      if (url.pathname === "/callback" || url.pathname === "/callback.html") {
        const trackingId =
          url.searchParams.get("OrderTrackingId") ||
          url.searchParams.get("orderTrackingId");

        let status = null;
        if (trackingId) {
          try {
            status = await getStatus(env, trackingId);
          } catch (e) {
            console.error("Callback status error:", e);
          }
        }

        const desc = (status && status.payment_status_description) || "UNKNOWN";
        const ok = desc.toUpperCase() === "COMPLETED";
        const amount = status && status.amount != null ? status.amount : "";
        const currency = status && status.currency ? status.currency : "KES";
        const ref =
          (status && status.merchant_reference) ||
          url.searchParams.get("OrderMerchantReference") ||
          "";

        const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>IDLK Donation</title>
<style>
  body{font-family:Inter,system-ui,sans-serif;background:#f7f7f7;margin:0;display:flex;align-items:center;justify-content:center;min-height:100vh}
  .card{background:#fff;max-width:520px;width:92%;padding:32px;border-radius:16px;box-shadow:0 10px 30px rgba(0,0,0,.08);text-align:center}
  .badge{width:64px;height:64px;border-radius:50%;margin:0 auto 16px;display:flex;align-items:center;justify-content:center;font-size:32px;color:#fff;background:${ok ? "#2ECC71" : "#F59E0B"}}
  h1{font-size:22px;margin:0 0 8px;color:#333}
  p{color:#666;line-height:1.5;margin:8px 0}
  .row{display:flex;justify-content:space-between;border-top:1px solid #eee;padding:8px 0;font-size:14px;color:#555}
  a.btn{display:inline-block;margin-top:20px;background:#3498DB;color:#fff;padding:10px 20px;border-radius:8px;text-decoration:none}
</style>
</head>
<body>
  <div class="card">
    <div class="badge">${ok ? "✓" : "!"}</div>
    <h1>${ok ? "Payment received" : "Payment status: " + desc}</h1>
    <p>${ok ? "Thank you for supporting IDLK." : "We could not confirm a completed payment yet."}</p>
    ${ref ? `<div class="row"><span>Reference</span><strong>${ref}</strong></div>` : ""}
    ${trackingId ? `<div class="row"><span>Tracking ID</span><strong style="font-size:12px">${trackingId}</strong></div>` : ""}
    ${amount ? `<div class="row"><span>Amount</span><strong>${currency} ${amount}</strong></div>` : ""}
    <div class="row"><span>Status</span><strong>${desc}</strong></div>
    <a class="btn" href="http://localhost:3000/IDLK-website-main/">Back to IDLK</a>
  </div>
</body>
</html>`;

        return new Response(html, {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }

      // ---------- HEALTH ----------
      if (url.pathname === "/") {
        return json({ status: "ok", service: "ildk-backend" }, env);
      }

      // ---------- 404 (must stay last) ----------
      return json({ error: "Not found", path: url.pathname }, env, 404);
    } catch (err) {
      console.error("Worker error:", err);
      return json({ error: err.message }, env, 500);
    }
  },
};