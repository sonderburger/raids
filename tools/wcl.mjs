import fs from "node:fs";

const HOST = "forever.warcraftlogs.com";
const GUILD = { name: "Sonder", server: "pvp", region: "us" };
const RAIDS = { hyjal: "Hyjal Summit", bd: "Barrow Deeps", ony: "Onyxia" };
const SINCE = Date.UTC(2026, 11, 9);
const TOP = 10;
const TOP_REFRESH = 12 * 3600e3;
const RESERVE = 150;
const OUT = "data/wcl.json", STATE = "data/state.json";

const errors = [];
const note = (where, e) => errors.push(`${where}: ${String(e?.message ?? e)}`.slice(0, 300));
const load = (p, d) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return d; } };
const parse = (v) => (typeof v === "string" ? JSON.parse(v) : v);

const id = process.env.WCL_CLIENT_ID, secret = process.env.WCL_CLIENT_SECRET;
let TOKEN, budget = { limit: 0, left: 0 };

async function token() {
  const r = await fetch(`https://${HOST}/oauth/token`, {
    method: "POST",
    headers: { Authorization: "Basic " + Buffer.from(`${id}:${secret}`).toString("base64"), "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=client_credentials",
  });
  if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 200)}`);
  return (await r.json()).access_token;
}

async function gql(query, variables = {}) {
  const r = await fetch(`https://${HOST}/api/v2/client`, {
    method: "POST",
    headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify({ query: query.replace("{", "{rateLimitData{limitPerHour pointsSpentThisHour} "), variables }),
  });
  if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 200)}`);
  const j = await r.json();
  const rl = j.data?.rateLimitData;
  if (rl) budget = { limit: rl.limitPerHour, left: rl.limitPerHour - rl.pointsSpentThisHour };
  if (j.errors) throw new Error(JSON.stringify(j.errors).slice(0, 300));
  return j.data;
}
const canSpend = () => budget.left > RESERVE;

const FIGHTS = "fights(killType:Encounters){id encounterID kill fightPercentage startTime endTime}";
const REPORTS = (extra) =>
  `query($z:Int,$p:Int,$s:Float,$e:Float${extra.args}){reportData{reports(zoneID:$z,page:$p,limit:25,startTime:$s,endTime:$e${extra.use}){has_more_pages data{code startTime ${FIGHTS}}}}}`;

function record(st, rep, encIds) {
  const pulls = st.pulls;
  if (st.codes && !st.codes.includes(rep.code)) st.codes.push(rep.code);
  for (const f of rep.fights ?? []) {
    if (!encIds.has(f.encounterID)) continue;
    const key = `${f.encounterID}:${Math.round((rep.startTime + f.startTime) / 20000)}`;
    if (pulls[key]) continue;
    pulls[key] = [f.kill ? 1 : 0, Math.round((f.endTime - f.startTime) / 1000), f.fightPercentage ?? null];
  }
}

function summarize(pulls, encIds) {
  const out = Object.fromEntries([...encIds].map((e) => [e, { pulls: 0, kills: 0, wipes: 0, best: null, fastest: null }]));
  for (const [key, [kill, dur, pct]] of Object.entries(pulls)) {
    const e = out[key.split(":")[0]];
    if (!e) continue;
    e.pulls++;
    if (kill) { e.kills++; e.fastest = e.fastest == null ? dur : Math.min(e.fastest, dur); }
    else { e.wipes++; if (pct != null) e.best = e.best == null ? pct : Math.min(e.best, pct); }
  }
  return out;
}

async function pages(zoneID, from, to, extra, onPage) {
  for (let page = 1; ; page++) {
    if (!canSpend()) return false;
    const d = await gql(REPORTS(extra), { z: zoneID, p: page, s: from, e: to, ...extra.vars });
    const r = d.reportData.reports;
    onPage(r.data);
    if (!r.has_more_pages) return true;
  }
}

const SCHOOLS = { 1: "physical", 2: "holy", 4: "fire", 8: "nature", 16: "frost", 32: "shadow", 64: "arcane" };

async function topExecution(enc) {
  const d = await gql("query($id:Int){worldData{encounter(id:$id){fightRankings(metric:execution)}}}", { id: enc });
  const fr = parse(d.worldData.encounter?.fightRankings) ?? {};
  const comps = [], dmg = {}, used = [];
  for (const r of fr.rankings ?? []) {
    if (used.length >= TOP || !canSpend()) break;
    const code = r.report?.code ?? r.code, fight = r.report?.fightID ?? r.fightID;
    if (!code || fight == null) continue;
    try {
      const q = await gql(
        "query($c:String,$f:[Int]){reportData{report(code:$c){t:table(dataType:DamageTaken,viewBy:Ability,fightIDs:$f) p:playerDetails(fightIDs:$f)}}}",
        { c: code, f: [fight] });
      const t = parse(q.reportData.report.t), p = parse(q.reportData.report.p);
      const pd = (p.data ?? p).playerDetails ?? {};
      const entries = (t.data ?? t).entries ?? [];
      const total = entries.reduce((s, x) => s + (x.total ?? 0), 0);
      if (!total) continue;
      comps.push({ tanks: (pd.tanks ?? []).length, healers: (pd.healers ?? []).length, dps: (pd.dps ?? []).length });
      for (const x of entries) {
        const k = x.name ?? String(x.guid);
        dmg[k] ??= { name: k, school: SCHOOLS[x.type] ?? "chaos", sum: 0 };
        dmg[k].sum += ((x.total ?? 0) / total) * 100;
      }
      used.push({ code, fight, duration: r.duration ?? null, guild: r.guild?.name ?? null });
    } catch (e) {
      if (!String(e.message).includes("archived")) note(`top ${enc} ${code}`, e);
    }
  }
  const n = used.length;
  if (!n) return null;
  const avg = (k) => Math.round((comps.reduce((s, c) => s + c[k], 0) / n) * 10) / 10;
  return {
    at: Date.now(),
    fights: n,
    comp: { tanks: avg("tanks"), healers: avg("healers"), dps: avg("dps") },
    comps,
    dmg: Object.values(dmg)
      .map((x) => ({ name: x.name, school: x.school, pct: Math.round((x.sum / n) * 10) / 10 }))
      .sort((a, b) => b.pct - a.pct)
      .slice(0, 12),
    from: used,
  };
}

async function main() {
  const state = load(STATE, {});
  state.zones ??= {};
  state.top ??= {};
  const out = { updated: Math.floor(Date.now() / 1000), guild: null, raids: {}, errors, budget: null };
  if (!id || !secret) { note("keys", "WCL_CLIENT_ID or WCL_CLIENT_SECRET is empty in the workflow"); return { out, state }; }
  TOKEN = await token();

  const zl = (await gql("{worldData{zones{id name encounters{id name}}}}")).worldData.zones ?? [];
  const zones = {};
  for (const z of zl)
    for (const [key, name] of Object.entries(RAIDS))
      if (z.name.toLowerCase().includes(name.toLowerCase()) && (!zones[key] || z.id > zones[key].id)) zones[key] = z;

  let guild = null;
  try {
    guild = (await gql("query($n:String,$s:String,$r:String){guildData{guild(name:$n,serverSlug:$s,serverRegion:$r){id name}}}",
      { n: GUILD.name, s: GUILD.server, r: GUILD.region })).guildData.guild;
    out.guild = guild;
  } catch (e) {
    note("guild", e);
  }

  const now = Date.now();
  const all = { args: "", use: "", vars: {} };
  const ctx = {};
  for (const [key, z] of Object.entries(zones)) {
    const encIds = new Set(z.encounters.map((e) => e.id));
    const st = (state.zones[z.id] ??= { until: now, cursor: null, dir: null, newest: null, backfilled: false, codes: [], pulls: {} });
    ctx[key] = { z, encIds, st };
    if (guild && canSpend()) {
      const gp = {};
      try {
        await pages(z.id, SINCE, now, { args: ",$g:Int", use: ",guildID:$g", vars: { g: guild.id } }, (reps) => reps.forEach((r) => record({ pulls: gp }, r, encIds)));
        ctx[key].guild = summarize(gp, encIds);
      } catch (e) {
        note(`guild logs ${key}`, e);
      }
    }
  }

  const due = Object.values(ctx).flatMap(({ z }) => z.encounters.map((e) => e.id))
    .filter((e) => !state.top[e] || now - (state.top[e].at ?? 0) > TOP_REFRESH)
    .sort((a, b) => (state.top[a]?.at ?? 0) - (state.top[b]?.at ?? 0));
  for (const enc of due) {
    if (budget.left < budget.limit * 0.3) break;
    try {
      const t = await topExecution(enc);
      state.top[enc] = t ?? { at: now, fights: 0 };
    } catch (e) {
      note(`top ${enc}`, e);
    }
  }

  for (const { z, encIds, st } of Object.values(ctx)) {
    try {
      let newest = st.newest ?? st.until;
      await pages(z.id, (st.newest ?? st.until) - 6 * 3600e3, now, all, (reps) => reps.forEach((r) => { record(st, r, encIds); newest = Math.max(newest, r.startTime); }));
      st.newest = newest;
    } catch (e) {
      note(`new logs ${z.name}`, e);
    }
  }

  const open = Object.values(ctx).filter((c) => !c.st.backfilled);
  while (open.length && canSpend()) {
    for (const c of [...open]) {
      if (!canSpend()) break;
      const { z, encIds, st } = c;
      try {
        const asc = st.dir === "asc";
        const d = await gql(REPORTS(all), { z: z.id, p: 1, s: asc ? st.cursor ?? SINCE : SINCE, e: asc ? st.until : st.cursor ?? st.until });
        const r = d.reportData.reports, data = r.data;
        if (data.length) {
          if (!st.dir && data.length > 1) st.dir = data[0].startTime <= data[data.length - 1].startTime ? "asc" : "desc";
          data.forEach((rep) => record(st, rep, encIds));
          const times = data.map((x) => x.startTime);
          st.cursor = st.dir === "asc" ? Math.max(...times) + 1 : Math.min(...times) - 1;
        }
        if (!data.length || !r.has_more_pages) { st.backfilled = true; open.splice(open.indexOf(c), 1); }
      } catch (e) {
        note(`older logs ${z.name}`, e);
        open.splice(open.indexOf(c), 1);
      }
    }
  }

  for (const [key, { z, encIds, st, guild: g }] of Object.entries(ctx)) {
    const logged = summarize(st.pulls, encIds);
    out.raids[key] = {
      zoneID: z.id,
      zone: z.name,
      scan: { reports: st.codes.length, complete: st.backfilled },
      encounters: Object.fromEntries(z.encounters.map((e) => {
        const t = state.top[e.id];
        return [e.id, { name: e.name, logged: logged[e.id], guild: g?.[e.id] ?? null, top: t?.fights ? t : null }];
      })),
    };
  }
  out.budget = budget;
  return { out, state };
}

const { out, state } = await main();
fs.mkdirSync("data", { recursive: true });
fs.writeFileSync(STATE, JSON.stringify(state));
const prev = load(OUT, {});
const body = ({ updated, budget, ...rest }) => JSON.stringify(rest);
if (body(prev) !== body(out)) fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
