import fs from "node:fs";

const GUILD = { name: "Sonder", server: "pvp", region: "us" };
const RAIDS = { hyjal: "Hyjal Summit", bd: "Barrow Deeps", ony: "Onyxia" };
const HOSTS = ["forever.warcraftlogs.com", "www.warcraftlogs.com", "classic.warcraftlogs.com", "fresh.warcraftlogs.com", "vanilla.warcraftlogs.com"];
const SINCE = Date.UTC(2026, 11, 9);
const TOP = 10;
const errors = [];
const note = (where, e) => errors.push(`${where}: ${String(e?.message ?? e)}`.slice(0, 400));

const id = process.env.WCL_CLIENT_ID, secret = process.env.WCL_CLIENT_SECRET;
if (!id || !secret) note("keys", "WCL_CLIENT_ID or WCL_CLIENT_SECRET is empty in the workflow");

async function token(host) {
  const r = await fetch(`https://${host}/oauth/token`, {
    method: "POST",
    headers: { Authorization: "Basic " + Buffer.from(`${id}:${secret}`).toString("base64"), "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=client_credentials",
  });
  if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 200)}`);
  return (await r.json()).access_token;
}

let HOST, TOKEN;
async function gql(query, variables = {}) {
  const r = await fetch(`https://${HOST}/api/v2/client`, {
    method: "POST",
    headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 200)}`);
  const j = await r.json();
  if (j.errors) throw new Error(JSON.stringify(j.errors).slice(0, 300));
  return j.data;
}
const parse = (v) => (typeof v === "string" ? JSON.parse(v) : v);

const probe = {};
async function findZones() {
  let best = null;
  for (const host of HOSTS) {
    try {
      HOST = host;
      const tok = await token(host);
      TOKEN = tok;
      const d = await gql("{worldData{zones{id name expansion{name} encounters{id name}}}}");
      const zones = {};
      for (const z of d.worldData.zones ?? [])
        for (const [key, name] of Object.entries(RAIDS))
          if (z.name.toLowerCase().includes(name.toLowerCase()) && (!zones[key] || z.id > zones[key].id)) zones[key] = z;
      probe[host] = Object.values(zones).map((z) => `${z.id} ${z.name} (${z.expansion?.name})`);
      const score = Object.keys(zones).length + (zones.hyjal ? 10 : 0) + (zones.bd ? 10 : 0);
      if (!best || score > best.score) best = { host, tok, zones, score };
    } catch (e) {
      note(host, e);
    }
  }
  if (!best) { HOST = null; return {}; }
  HOST = best.host;
  TOKEN = best.tok;
  return best.zones;
}

async function budgetLeft() {
  try {
    const r = (await gql("{rateLimitData{limitPerHour pointsSpentThisHour}}")).rateLimitData;
    return r.limitPerHour - r.pointsSpentThisHour;
  } catch {
    return 0;
  }
}

const FIGHTS = "fights(killType:Encounters){id encounterID kill fightPercentage startTime endTime}";
const blank = () => ({ pulls: 0, kills: 0, wipes: 0, best: null, fastest: null });

function tally(store, reports) {
  for (const rep of reports)
    for (const f of rep.fights ?? []) {
      const e = store.byId[f.encounterID];
      if (!e) continue;
      const key = `${f.encounterID}:${Math.round((rep.startTime + f.startTime) / 20000)}`;
      if (store.seen.has(key)) continue;
      store.seen.add(key);
      e.pulls++;
      const dur = Math.round((f.endTime - f.startTime) / 1000);
      if (f.kill) {
        e.kills++;
        e.fastest = e.fastest == null ? dur : Math.min(e.fastest, dur);
      } else {
        e.wipes++;
        if (f.fightPercentage != null) e.best = e.best == null ? f.fightPercentage : Math.min(e.best, f.fightPercentage);
      }
    }
}

async function scan(zoneID, encounters, filter, maxPages) {
  const store = { seen: new Set(), byId: Object.fromEntries(encounters.map((e) => [e.id, blank()])) };
  let reports = 0, complete = false;
  for (let page = 1; page <= maxPages; page++) {
    if ((await budgetLeft()) < 400) { note(`scan ${zoneID}`, "stopped early, API points low"); break; }
    const d = await gql(
      `query($z:Int,$p:Int,$s:Float${filter.args}){reportData{reports(zoneID:$z,page:$p,limit:25,startTime:$s${filter.use}){has_more_pages data{code startTime ${FIGHTS}}}}}`,
      { z: zoneID, p: page, s: SINCE, ...filter.vars });
    const r = d.reportData.reports;
    reports += r.data.length;
    tally(store, r.data);
    if (!r.has_more_pages) { complete = true; break; }
  }
  for (const v of Object.values(store.byId)) Object.assign(v, { reports, complete });
  return store.byId;
}

const SCHOOLS = { 1: "physical", 2: "holy", 4: "fire", 8: "nature", 16: "frost", 32: "shadow", 64: "arcane" };

async function topExecution(enc) {
  const d = await gql("query($id:Int){worldData{encounter(id:$id){fightRankings(metric:execution)}}}", { id: enc });
  const fr = parse(d.worldData.encounter?.fightRankings) ?? {};
  const list = (fr.rankings ?? []).slice(0, TOP);
  const comps = [], dmg = {}, used = [];
  for (const r of list) {
    const code = r.report?.code ?? r.code, fight = r.report?.fightID ?? r.fightID;
    if (!code || fight == null) continue;
    try {
      const q = await gql(
        "query($c:String,$f:[Int]){reportData{report(code:$c){t:table(dataType:DamageTaken,fightIDs:$f) p:playerDetails(fightIDs:$f)}}}",
        { c: code, f: [fight] });
      const t = parse(q.reportData.report.t), p = parse(q.reportData.report.p);
      const pd = (p.data ?? p).playerDetails ?? {};
      comps.push({ tanks: (pd.tanks ?? []).length, healers: (pd.healers ?? []).length, dps: (pd.dps ?? []).length });
      const entries = (t.data ?? t).entries ?? [];
      const total = entries.reduce((s, x) => s + (x.total ?? 0), 0) || 1;
      for (const x of entries) {
        dmg[x.name] ??= { name: x.name, school: SCHOOLS[x.type] ?? "chaos", sum: 0 };
        dmg[x.name].sum += ((x.total ?? 0) / total) * 100;
      }
      used.push({ code, fight, duration: r.duration ?? null, guild: r.guild?.name ?? null });
    } catch (e) {
      note(`top ${enc} ${code}`, e);
    }
  }
  const n = used.length;
  if (!n) return null;
  const avg = (k) => Math.round((comps.reduce((s, c) => s + c[k], 0) / n) * 10) / 10;
  return {
    fights: n,
    rankedKills: fr.count ?? null,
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
  const out = { updated: Math.floor(Date.now() / 1000), host: null, guild: null, raids: {}, errors, probe };
  if (!id || !secret) return out;
  const zones = await findZones();
  out.host = HOST;
  if (!HOST) return out;
  let guild = null;
  try {
    guild = (await gql("query($n:String,$s:String,$r:String){guildData{guild(name:$n,serverSlug:$s,serverRegion:$r){id name server{name slug}}}}",
      { n: GUILD.name, s: GUILD.server, r: GUILD.region })).guildData.guild;
    out.guild = guild;
  } catch (e) {
    note("guild", e);
  }
  for (const [key, z] of Object.entries(zones)) {
    const raid = { zoneID: z.id, zone: z.name, encounters: {} };
    out.raids[key] = raid;
    for (const e of z.encounters) raid.encounters[e.id] = { name: e.name, logged: null, guild: null, top: null };
    try {
      const all = await scan(z.id, z.encounters, { args: "", use: "", vars: {} }, 120);
      for (const [eid, v] of Object.entries(all)) raid.encounters[eid].logged = v;
    } catch (e) {
      note(`all logs ${key}`, e);
    }
    if (guild)
      try {
        const g = await scan(z.id, z.encounters, { args: ",$g:Int", use: ",guildID:$g", vars: { g: guild.id } }, 20);
        for (const [eid, v] of Object.entries(g)) raid.encounters[eid].guild = v;
      } catch (e) {
        note(`guild logs ${key}`, e);
      }
    for (const e of z.encounters) {
      if ((await budgetLeft()) < 300) { note(`top ${e.id}`, "skipped, API points low"); continue; }
      try {
        raid.encounters[e.id].top = await topExecution(e.id);
      } catch (err) {
        note(`top ${e.id}`, err);
      }
    }
  }
  return out;
}

const data = await main();
fs.mkdirSync("data", { recursive: true });
const path = "data/wcl.json";
let old = {};
try { old = JSON.parse(fs.readFileSync(path, "utf8")); } catch {}
const body = ({ updated, ...rest }) => JSON.stringify(rest);
if (body(old) !== body(data)) fs.writeFileSync(path, JSON.stringify(data, null, 1));
