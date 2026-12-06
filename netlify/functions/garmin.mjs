// Netlify Function: netlify/functions/garmin.mjs
// Uses official Garmin Connect Personal API endpoints (personal.connectapi.garmin.com)

let cachedToken = "";
let cachedTokenExp = 0;
let cachedKeyHash = "";

async function getAccessToken(apiKey, forceRefresh = false) {
  if (!forceRefresh && cachedToken && cachedKeyHash === apiKey && Date.now() < cachedTokenExp) {
    return { token: cachedToken };
  }
  const tokRes = await fetch(
    "https://personal.connectapi.garmin.com/personalapitoken-service/personal-api/personal-api-key/token",
    {
      method: "POST",
      headers: {
        Authorization: `ApiKey ${apiKey}`,
        Accept: "application/json"
      }
    }
  );
  if (!tokRes.ok) {
    const txt = await tokRes.text().catch(() => "");
    return { error: `Garmin rejected your key (code ${tokRes.status}). Make sure you pasted your Personal API Key.`, detail: txt.slice(0, 200), status: tokRes.status };
  }
  const tokJson = await tokRes.json().catch(() => ({}));
  const token = tokJson.access_token || tokJson.token || "";
  if (!token) {
    return { error: "Garmin did not return an access token.", status: 502 };
  }
  cachedToken = token;
  cachedKeyHash = apiKey;
  cachedTokenExp = Date.now() + 23 * 60 * 60 * 1000;
  return { token };
}

function daysAgo(isoDate, numDays) {
  const dt = new Date(isoDate + "T12:00:00Z");
  dt.setUTCDate(dt.getUTCDate() - numDays);
  return dt.toISOString().slice(0, 10);
}

async function garminGet(path, token) {
  const res = await fetch(`https://personal.connectapi.garmin.com${path}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json"
    }
  });
  if (!res.ok) return { ok: false, status: res.status };
  if (res.status === 204) return { ok: true, status: 204, data: null };
  const data = await res.json().catch(() => null);
  return { ok: true, status: res.status, data };
}

function extractCaloriesIn(foodData) {
  if (!foodData) return null;
  if (typeof foodData.totalCalories === "number" && foodData.totalCalories > 0) return Math.round(foodData.totalCalories);
  if (typeof foodData.caloriesConsumed === "number" && foodData.caloriesConsumed > 0) return Math.round(foodData.caloriesConsumed);
  const items = Array.isArray(foodData)
    ? foodData
    : (foodData.foodLogs || foodData.entries || foodData.meals || foodData.items || []);
  if (!Array.isArray(items) || !items.length) return null;
  let total = 0;
  for (const item of items) {
    const c = Number(item?.calories ?? item?.kilocalories ?? item?.kcal ?? item?.nutrition?.calories ?? 0);
    if (!isNaN(c) && c > 0) total += c;
  }
  return total > 0 ? Math.round(total) : null;
}

function extractWeightKg(weightData) {
  if (!weightData) return null;
  const list = Array.isArray(weightData)
    ? weightData
    : (weightData.dailyWeightSummaries || weightData.dateWeightList || weightData.weightSummaries || []);
  let grams = 0;
  if (Array.isArray(list) && list.length) {
    for (let i = list.length - 1; i >= 0; i--) {
      const entry = list[i]?.latestWeight || list[i]?.allWeightMetrics?.[0] || list[i];
      const w = Number(entry?.weight || entry?.weightInGrams || 0);
      if (w > 0) { grams = w; break; }
    }
  } else {
    grams = Number(weightData?.latestWeight?.weight || weightData?.weight || 0);
  }
  if (grams <= 0) return null;
  return grams > 500 ? Number((grams / 1000).toFixed(1)) : Number(grams.toFixed(1));
}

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
        JSON.stringify({ ok: false, error: "No Garmin key saved yet. Paste your Personal API Key in Setup first." }),
        { status: 400, headers }
      );
    }

    const date = (url.searchParams.get("date") || body.date || new Date().toISOString().slice(0, 10)).slice(0, 10);
    const from30 = daysAgo(date, 30);

    let tok = await getAccessToken(apiKey, false);
    if (tok.error) {
      return new Response(JSON.stringify({ ok: false, error: tok.error, detail: tok.detail }), { status: 502, headers });
    }

    // Daily Summary (v1 daily with calendarDate, fallback to v2 dailysummaries)
    let sumRes = await garminGet(`/usersummary-service/usersummary/daily?calendarDate=${date}`, tok.token);
    if (sumRes.status === 401) {
      tok = await getAccessToken(apiKey, true);
      if (tok.error) return new Response(JSON.stringify({ ok: false, error: tok.error }), { status: 502, headers });
      sumRes = await garminGet(`/usersummary-service/usersummary/daily?calendarDate=${date}`, tok.token);
    }
    if (!sumRes.ok || !sumRes.data) {
      sumRes = await garminGet(`/usersummary-service/v2/dailysummaries?startDate=${date}&endDate=${date}`, tok.token);
    }

    // Weight (last 30 days so latest weigh-in is always found) & Nutrition food logs
    const [weightRangeRes, foodRes] = await Promise.all([
      garminGet(`/weight-service/weight/range/${from30}/${date}`, tok.token),
      garminGet(`/nutrition-service/food/logs/${date}`, tok.token)
    ]);

    let weightData = weightRangeRes.ok ? weightRangeRes.data : null;
    if (!extractWeightKg(weightData)) {
      const weightAllRes = await garminGet(`/weight-service/weight/all/${from30}/${date}`, tok.token);
      if (weightAllRes.ok) weightData = weightAllRes.data;
    }

    let calBurn = null;
    let calIn = null;
    let km = null;

    if (sumRes.ok && sumRes.data) {
      const item = Array.isArray(sumRes.data) ? (sumRes.data[0] || {}) : sumRes.data;
      const activeCal = Number(item.activeKilocalories ?? item.activeCalories ?? 0);
      const totalCal = Number(item.totalKilocalories ?? item.totalCalories ?? 0);
      const burned = activeCal > 0 ? activeCal : totalCal;
      const eaten = Number(item.consumedKilocalories ?? item.caloriesConsumed ?? 0);
      const meters = Number(item.totalDistanceMeters ?? item.distanceInMeters ?? 0);
      if (burned > 0) calBurn = Math.round(burned);
      if (eaten > 0) calIn = Math.round(eaten);
      if (meters > 0) km = Number((meters / 1000).toFixed(1));
    }

    if (calIn === null && foodRes.ok && foodRes.data) {
      calIn = extractCaloriesIn(foodRes.data);
    }

    const kg = extractWeightKg(weightData);

    return new Response(
      JSON.stringify({
        ok: true,
        date,
        calBurn,
        calIn,
        km,
        kg,
        statusCodes: {
          summary: sumRes.status,
          weight: weightRangeRes.status,
          nutrition: foodRes.status
        }
      }),
      { status: 200, headers }
    );
  } catch (err) {
    return new Response(
      JSON.stringify({ ok: false, error: err?.message || "Server error while reaching Garmin." }),
      { status: 500, headers }
    );
  }
};
