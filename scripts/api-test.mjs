// API integration test against `wrangler dev` (local D1).
const B = process.argv[2] ?? "http://127.0.0.1:8799";
const call = async (method, path, body, auth, extra = {}) => {
  const r = await fetch(B + path, { method, headers: { "content-type": "application/json", ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...extra }, body: body ? JSON.stringify(body) : undefined });
  return [r.status, await r.json().catch(() => null)];
};
const gz = async (s) => Buffer.from(await new Response(new Blob([s]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer()).toString("base64");
const ok = (c, m) => { console.log((c ? "ok  " : "FAIL") + " " + m); if (!c) process.exitCode = 1; };

const page = await fetch(B + "/");
ok(page.status === 200 && (await page.text()).includes("<div id=\"words\""), "serves the app");
const spa = await fetch(B + "/some/deep/link");
ok(spa.status === 200, "SPA fallback");
const [s1, u] = await call("POST", "/api/user");
ok(s1 === 200 && /^[0-9a-f]{32}$/.test(u.id), "creates a sync code");
const code = `${u.id}.${u.token}`;
ok((await call("GET", "/api/profile", null, `${u.id}.${"0".repeat(64)}`))[0] === 401, "rejects a wrong token");
ok((await call("POST", "/api/user", null, null, { origin: "https://evil.example" }))[0] === 403, "rejects other origins");
const round = (id) => ({ id, ts: 1e12 + id, date: "2026-12-29", kind: "words", purpose: "practice", wpm: 80, acc: 0.95, ms: 20000, v: "0.11.0" });
const rs = [];
for (let i = 1; i <= 5; i++) rs.push({ ...round(i), data: await gz(JSON.stringify({ id: i, words: ["a"], events: [] })) });
let [s2, r2] = await call("POST", "/api/rounds", { rounds: rs, version: "0.11.0" }, code);
ok(s2 === 200 && r2.total === 5, `uploads rounds (${JSON.stringify(r2)})`);
[s2, r2] = await call("POST", "/api/rounds", { rounds: rs.slice(0, 2) }, code);
ok(r2.total === 5, "re-upload is idempotent");
[s2, r2] = await call("POST", "/api/rounds", { rounds: [{ ...round(9), data: Buffer.from("not gzip at all, really").toString("base64") }] }, code);
ok(r2.rejected === 1 && r2.total === 5, "rejects non-gzip data");
const [s3, g] = await call("GET", "/api/rounds?after=2", null, code);
ok(s3 === 200 && g.rounds.length === 3 && g.rounds[0].id === 3, "pages rounds");
ok((await call("PUT", "/api/profile", { data: await gz("{}") }, code))[0] === 200, "stores profile");
const [, p] = await call("GET", "/api/profile", null, code);
ok(p.data && p.rounds === 5, "reads profile");
const [, st] = await call("GET", "/api/stats");
ok(st.rounds >= 5, `stats ${JSON.stringify(st)}`);
ok((await call("DELETE", "/api/user", null, code))[0] === 200, "deletes");
ok((await call("GET", "/api/profile", null, code))[0] === 401, "gone after delete");
