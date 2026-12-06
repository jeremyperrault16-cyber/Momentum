// Netlify Function: netlify/functions/garmin.mjs
// Exchanges your Garmin Personal API Key for a 24-hour token on the server (no browser CORS block)
// and fetches today's Calories Burned, Calories In, Distance (km), and Weight (kg).

let cachedToken = "";
let cachedTokenExp = 0;

export default async (req) => {
  const headers = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, x-garmin-key",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS"
  };

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }

  try {
    const url = new URL(req.url);
    const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};
    const apiKey = (
      req.headers.get("x-garmin-key") ||
      body.apiKey ||
      process.env.GARMIN_PERSONAL_API_KEY ||
      ""
    ).trim();

    if (!apiKey) {
      return new Response(
        JSON.stringify({ ok: false, error: "Missing Garmin Personal API Key." }),
        { status: 400, headers }
      );
    }

    const date = (url.searchParams.get("date") || body.date || new Date().toISOString().slice(0, 10)).slice(0, 10);

    // Step 1: Exchange Personal API Key for a 24h access token
    let token = cachedToken;
    if (!token || Date.now() >= cachedTokenExp) {
      const tokRes = await fetch(
        "https://personal.connectapi.garmin.com/personalapitoken-service/personal-api/personal-api-key/token",
        {
          method: "POST",
          headers: { Authorization: `ApiKey ${apiKey}` }
        }
      );

      if (!tokRes.ok) {
        const txt = await tokRes.text().catch(() => "");
        return new Response(
          JSON.stringify({
            ok: false,
            error: `Garmin token error (${tokRes.status}). Check that your Personal API Key is valid.`,
            detail: txt.slice(0, 200)
          }),
          { status: 502, headers }
        );
      }

      const tokJson = await tokRes.json();
      token = tokJson.access_token || tokJson.token || "";
      if (!token) {
        return new Response(
          JSON.stringify({ ok: false, error: "Garmin did not return an access token." }),
          { status: 502, headers }
        );
      }
      cachedToken = token;
      cachedTokenExp = Date.now() + 23 * 60 * 60 * 1000;
    }

    const authHeaders = { Authorization: `Bearer ${token}` };

    // Step 2: Fetch Daily Summary & Weight in parallel
    const [sumRes, weightRes] = await Promise.all([
      fetch(
        `https://personal.connectapi.garmin.com/usersummary-service/usersummary/daily/${date}`,
        { headers: authHeaders }
      ).catch(() => null),
      fetch(
        `https://personal.connectapi.garmin.com/weight-service/weight/all/${date}/${date}`,
        { headers: authHeaders }
      ).catch(() => null)
    ]);

    let calBurn = null;
    let calIn = null;
    let km = null;
    let kg = null;

    if (sumRes && sumRes.ok) {
      const s = await sumRes.json().catch(() => ({}));
      const item = Array.isArray(s) ? (s[0] || {}) : s;
      const burned = Number(item.totalKilocalories ?? item.activeKilocalories ?? 0);
      const eaten = Number(item.consumedKilocalories ?? item.caloriesConsumed ?? 0);
      const meters = Number(item.totalDistanceMeters ?? 0);
      if (burned > 0) calBurn = Math.round(burned);
      if (eaten > 0) calIn = Math.round(eaten);
      if (meters > 0) km = Number((meters / 1000).toFixed(1));
    }

    if (weightRes && weightRes.ok) {
      const w = await weightRes.json().catch(() => ({}));
      const list = Array.isArray(w)
        ? w
        : (w.dailyWeightSummaries || w.dateWeightList || []);
      const latest = list[list.length - 1]?.latestWeight || list[list.length - 1] || w;
      const grams = Number(latest?.weight || 0);
      if (grams > 0) {
        kg = grams > 500 ? Number((grams / 1000).toFixed(1)) : Number(grams.toFixed(1));
      }
    }

    return new Response(
      JSON.stringify({
        ok: true,
        date,
        calBurn,
        calIn,
        km,
        kg
      }),
      { status: 200, headers }
    );
  } catch (err) {
    return new Response(
      JSON.stringify({ ok: false, error: err?.message || "Unexpected server error" }),
      { status: 500, headers }
    );
  }
};
