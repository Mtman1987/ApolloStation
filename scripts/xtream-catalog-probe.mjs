// Xtream catalog probe: verifies the provisioned HEARMEOUT_XTREAM_* login
// against the provider and searches the catalog. Prints counts, titles, and
// a stream range-probe status only — never the server address or credentials.
const base = (process.env.HEARMEOUT_XTREAM_BASE_URL || "").replace(/\/$/, "");
const username = process.env.HEARMEOUT_XTREAM_USERNAME || "";
const password = process.env.HEARMEOUT_XTREAM_PASSWORD || "";
const search = (process.env.XTREAM_SEARCH || "South Park").toLowerCase();
// Results also go out as workflow annotations so they are readable through
// the check-runs API (job logs are not fetchable through every client).
const report = [];
const emit = (line) => { console.log(line); report.push(line); };
const flushReport = () => {
  // One multi-line annotation: GitHub drops notices past ~10 per step.
  if (process.env.GITHUB_ACTIONS && report.length) {
    const encoded = report.join("\n").replace(/%/g, "%25").replace(/\n/g, "%0A");
    console.log(`::notice::${encoded}`);
  }
};
if (!base || !username || !password) {
  console.error("HEARMEOUT_XTREAM_BASE_URL/_USERNAME/_PASSWORD secrets are not all set.");
  process.exit(1);
}

async function api(action) {
  const url = new URL(`${base}/player_api.php`);
  url.searchParams.set("username", username);
  url.searchParams.set("password", password);
  if (action) url.searchParams.set("action", action);
  const response = await fetch(url, {
    headers: { "user-agent": "Mozilla/5.0 (ApolloStation catalog probe)" },
    signal: AbortSignal.timeout(60_000),
  });
  const text = await response.text();
  let data;
  try { data = JSON.parse(text); } catch { data = null; }
  return { status: response.status, data, bytes: text.length };
}

function hits(list, label) {
  if (!Array.isArray(list)) { emit(`${label}: not a list`); return []; }
  const found = list.filter((item) => String(item?.name || "").toLowerCase().includes(search));
  emit(`${label}: ${list.length} entries, ${found.length} match "${search}"`);
  for (const item of found.slice(0, 10)) {
    const extra = [item.container_extension, item.releaseDate || item.year, item.rating]
      .filter(Boolean).join(" · ");
    emit(`  - ${item.name}${extra ? ` (${extra})` : ""}`);
  }
  return found;
}

try {
  const auth = await api();
  const info = auth.data?.user_info;
  emit(`auth: HTTP ${auth.status}, authenticated=${info?.auth === 1}, status=${info?.status ?? "unknown"}` +
    (info?.exp_date ? `, expires=${new Date(Number(info.exp_date) * 1000).toISOString().slice(0, 10)}` : "") +
    (info?.max_connections ? `, max_connections=${info.max_connections}, active=${info.active_cons ?? "?"}` : ""));
  if (info?.auth !== 1) process.exit(2);

  const [live, vod, series] = await Promise.all([
    api("get_live_streams"), api("get_vod_streams"), api("get_series"),
  ]);
  hits(live.data, "live TV");
  const vodHits = hits(vod.data, "movies (VOD)");
  hits(series.data, "series");

  const first = vodHits.find((item) => item.stream_id && item.container_extension);
  if (first) {
    const streamUrl = `${base}/movie/${encodeURIComponent(username)}/${encodeURIComponent(password)}/${first.stream_id}.${first.container_extension}`;
    const response = await fetch(streamUrl, {
      headers: { "user-agent": "Mozilla/5.0 (ApolloStation catalog probe)", range: "bytes=0-4095" },
      signal: AbortSignal.timeout(30_000),
    });
    const body = await response.arrayBuffer();
    emit(`video probe "${first.name}": HTTP ${response.status}, content-type=${response.headers.get("content-type")}, bytes=${body.byteLength}`);
  } else {
    emit("video probe: no VOD hit with a stream id to test");
  }
  flushReport();
} catch (error) {
  flushReport();
  // Never print the URL (it embeds credentials); name/code only.
  console.error(`probe failed: ${error?.name || "Error"} ${error?.cause?.code || ""}`.trim());
  process.exit(3);
}
