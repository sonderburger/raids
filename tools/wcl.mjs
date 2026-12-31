import fs from "node:fs";

const HOST = "forever.warcraftlogs.com";
const GUILD = { name: "Sonder", server: "pvp", region: "us" };
const RAIDS = { hyjal: "Hyjal Summit", bd: "Barrow Deeps", ony: "Onyxia" };
const SIZE = { hyjal: 20, bd: 10, ony: 40 };
const SINCE = Date.UTC(2026, 11, 9);
const DAY = 24 * 3600e3;
const TOP = 10;
function weekStart(now) {
  const d = new Date(now);
  let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 15) - ((d.getUTCDay() - 3 + 7) % 7) * 864e5;
  if (t > now) t -= 7 * 864e5;
  return t;
}
const RESERVE = 60;
const DIR = process.env.DATA_DIR || "data";
const OUT = `${DIR}/wcl.json`, STATE = `${DIR}/state.json`;
const SCHOOLS = { 1: "physical", 2: "holy", 4: "fire", 8: "nature", 16: "frost", 32: "shadow", 64: "arcane" };

const errors = [];
const note = (where, e) => errors.push(`${where}: ${String(e?.message ?? e)}`.slice(0, 300));
const load = (p, d) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return d; } };
const parse = (v) => (typeof v === "string" ? JSON.parse(v) : v);
const round = (x) => Math.round(x * 10) / 10;

const id = process.env.WCL_CLIENT_ID, secret = process.env.WCL_CLIENT_SECRET;
let TOKEN, budget = { limit: 1000, left: 0 };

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
    body: JSON.stringify({ query: query.replace("{", "{rateLimitData{limitPerHour pointsSpentThisHour pointsResetIn} "), variables }),
  });
  if (r.status === 429) budget.left = 0;
  if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 200)}`);
  const j = await r.json();
  const rl = j.data?.rateLimitData;
  if (rl) budget = { limit: rl.limitPerHour, left: rl.limitPerHour - rl.pointsSpentThisHour, resetIn: rl.pointsResetIn };
  if (j.errors) {
    const msg = JSON.stringify(j.errors);
    if (msg.includes("database points")) budget.left = 0; // out of points: stop spending this run
    throw new Error(msg.slice(0, 300));
  }
  return j.data;
}
const canSpend = (keep = RESERVE) => budget.left > keep;
const quiet = (e) => String(e?.message).includes("archived");

const ENEMY = new Set(["NPC", "Boss"]);
function abilityRows(entries) {
  const rows = [];
  for (const x of entries ?? []) {
    const srcs = (x.sources ?? []).filter((s) => ENEMY.has(s.type) && s.name !== "Environment");
    if (!srcs.length) continue;
    const enemyTotal = srcs.reduce((t, s) => t + (s.total ?? 0), 0);
    if (!enemyTotal) continue;
    const frac = x.total ? enemyTotal / x.total : 1;
    const base = { type: x.type, abilityIcon: x.abilityIcon, guid: x.guid, hitdetails: x.hitdetails, hitCount: Math.round((x.hitCount ?? 0) * frac), tickCount: Math.round((x.tickCount ?? 0) * frac) };
    if (/^melee$/i.test(x.name)) {
      for (const s of srcs) {
        const f = (s.total ?? 0) / (x.total || 1);
        rows.push({ ...base, name: `Melee (${s.name})`, total: s.total ?? 0, hitCount: Math.round((x.hitCount ?? 0) * f), tickCount: 0, hitdetails: [], sources: [s] });
      }
    } else rows.push({ ...base, name: x.name, total: enemyTotal, sources: srcs });
  }
  return rows.filter((r) => r.total > 0);
}

const ascii = (t) => /^[\x00-\x7F]*$/.test(t ?? "");
const akey = (name, id) => (/^Melee/.test(name) || !id ? name : `#${id}`);

function shareTable(lists) {
  const acc = {};
  let n = 0;
  for (const entries of lists) {
    const rows = abilityRows(entries);
    const total = rows.reduce((s, x) => s + x.total, 0);
    if (!total) continue;
    n++;
    for (const x of rows) {
      const key = akey(x.name, x.guid);
      acc[key] ??= { name: x.name, school: SCHOOLS[x.type] ?? "chaos", icon: x.abilityIcon ?? null, id: x.guid ?? null, sum: 0, dmg: 0, hits: 0, max: 0, lo: 0, hi: 0 };
      const a = acc[key];
      if (!ascii(a.name) && ascii(x.name)) a.name = x.name;
      a.sum += (x.total / total) * 100;
      a.dmg += x.total;
      a.hits += (x.hitCount ?? 0) + (x.tickCount ?? 0);
      for (const h of x.hitdetails ?? []) {
        a.max = Math.max(a.max, h.max ?? 0);
        if (h.type === "Hit" || h.type === "Tick") { if (h.min && (!a.lo || h.min < a.lo)) a.lo = h.min; if (h.max > a.hi) a.hi = h.max; }
      }
    }
  }
  const rows = Object.values(acc).map((x) => ({ name: x.name, school: x.school, icon: x.icon, id: x.id, pct: round(x.sum / (n || 1)), avg: x.hits ? Math.round(x.dmg / x.hits) : null, max: x.max || null, lo: x.lo || null, hi: x.hi || null })).filter((x) => ascii(x.name)).sort((a, b) => b.pct - a.pct);
  const schools = {};
  for (const r of rows) schools[r.school] = round((schools[r.school] ?? 0) + r.pct);
  return { dmg: rows.filter((r) => r.pct >= 0.5).slice(0, 14), schools };
}

const REPORTS = (extra) =>
  `query($z:Int,$p:Int,$s:Float,$e:Float${extra.args}){reportData{reports(zoneID:$z,page:$p,limit:25,startTime:$s,endTime:$e${extra.use}){has_more_pages data{code startTime fights(killType:Encounters){id encounterID kill fightPercentage startTime endTime}}}}}`;

function record(st, rep, encIds) {
  if (st.codes) { if (st.codes.includes(rep.code)) return; st.codes.push(rep.code); }
  for (const f of rep.fights ?? []) {
    if (!encIds.has(f.encounterID)) continue;
    const key = `${f.encounterID}:${Math.round((rep.startTime + f.startTime) / 20000)}`;
    if (st.pulls[key]) continue;
    st.pulls[key] = [f.kill ? 1 : 0, f.fightPercentage ?? null];
    if (!f.kill && st.wipes) {
      const w = (st.wipes[f.encounterID] ??= []);
      w.push([rep.code, f.id, rep.startTime + f.startTime]);
      w.sort((a, b) => b[2] - a[2]);
      w.length = Math.min(w.length, 25);
    }
  }
}

function summarize(pulls, encIds) {
  const out = Object.fromEntries([...encIds].map((e) => [e, { pulls: 0, kills: 0, wipes: 0, best: null }]));
  for (const [key, [kill, pct]] of Object.entries(pulls)) {
    const e = out[key.split(":")[0]];
    if (!e) continue;
    e.pulls++;
    if (kill) e.kills++;
    else { e.wipes++; if (pct != null) e.best = e.best == null ? pct : Math.min(e.best, pct); }
  }
  return out;
}

async function window(st, z, encIds, from, to, extra) {
  for (let page = 1; ; page++) {
    if (!canSpend()) return false;
    const r = (await gql(REPORTS(extra), { z: z.id, p: page, s: from, e: to, ...extra.vars })).reportData.reports;
    r.data.forEach((rep) => record(st, rep, encIds));
    if (!r.has_more_pages || !r.data.length) return true;
  }
}

async function retable(prev) {
  const tables = [], from = [];
  for (const [code, fight] of prev.from) {
    if (!canSpend()) break;
    try {
      const t = parse((await gql("query($c:String,$f:[Int]){reportData{report(code:$c){table(dataType:DamageTaken,viewBy:Ability,fightIDs:$f)}}}", { c: code, f: [fight] })).reportData.report.table);
      tables.push((t.data ?? t).entries ?? []);
      from.push([code, fight]);
    } catch (e) {
      if (!quiet(e)) note(`retable ${code}`, e);
    }
  }
  if (!tables.length) return null;
  return { ...prev, at: Date.now(), ...shareTable(tables), tables: tables.length, from };
}

const CUT = Date.UTC(2026, 11, 16, 15);
const killAt = (r) => r.startTime ?? r.report?.startTime ?? 0;
const isPre = (t) => !t || t.pre !== false;

async function topKills(enc) {
  const rank = async (metric) => parse((await gql(`query($id:Int){worldData{encounter(id:$id){fightRankings(metric:${metric})}}}`, { id: enc })).worldData.encounter?.fightRankings) ?? {};
  const ex = await rank("execution"), sp = await rank("speed");
  const seen = new Set();
  const post = [...(ex.rankings ?? []), ...(sp.rankings ?? [])].filter((r) => {
    const k = `${r.report?.code}:${r.report?.fightID}`;
    if (killAt(r) < CUT || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const pre = post.length < 3;
  const ranks = pre ? (ex.rankings ?? []).slice(0, TOP) : post.slice(0, TOP);
  if (!ranks.length) return null;
  const tables = [], from = [];
  for (const r of ranks) {
    if (!canSpend()) break;
    try {
      const t = parse((await gql("query($c:String,$f:[Int]){reportData{report(code:$c){table(dataType:DamageTaken,viewBy:Ability,fightIDs:$f)}}}",
        { c: r.report.code, f: [r.report.fightID] })).reportData.report.table);
      tables.push((t.data ?? t).entries ?? []);
      from.push([r.report.code, r.report.fightID]);
    } catch (e) {
      if (!quiet(e)) note(`top ${enc}`, e);
    }
  }
  const avg = (f) => round(ranks.reduce((s, r) => s + f(r), 0) / ranks.length);
  return {
    at: Date.now(),
    fights: ranks.length,
    pre,
    comp: { tanks: avg((r) => r.tanks ?? 0), healers: avg((r) => r.healers ?? 0), dps: avg((r) => (r.melee ?? 0) + (r.ranged ?? 0)), melee: avg((r) => r.melee ?? 0), ranged: avg((r) => r.ranged ?? 0) },
    fastest: sp.rankings?.[0]?.duration ? Math.round(sp.rankings[0].duration / 1000) : null,
    ...shareTable(tables),
    tables: tables.length,
    from,
  };
}

const CAP = 1000;
async function countSlice(enc, region, server) {
  const args = (region ? `,serverRegion:"${region}"` : "") + (server ? `,serverSlug:"${server}"` : "");
  const page = async (p) => {
    const r = parse((await gql(`query($id:Int,$p:Int){worldData{encounter(id:$id){fightRankings(metric:speed,page:$p${args})}}}`, { id: enc, p })).worldData.encounter?.fightRankings) ?? {};
    return { n: (r.rankings ?? []).length, more: !!r.hasMorePages };
  };
  const first = await page(1);
  if (!first.more) return first.n;
  let lo = 1, hi = CAP / 50;
  const end = await page(hi);
  if (end.n === 50 || end.more) return CAP;
  if (end.n) return (hi - 1) * 50 + end.n;
  while (hi - lo > 1) {
    if (!canSpend()) throw new Error("points");
    const mid = (lo + hi) >> 1;
    const r = await page(mid);
    if (r.more) lo = mid;
    else if (r.n) return (mid - 1) * 50 + r.n;
    else hi = mid;
  }
  return (lo - 1) * 50 + (await page(lo)).n;
}

let REGIONS = null;
async function regions() {
  if (REGIONS) return REGIONS;
  const d = await gql("{worldData{regions{slug servers(limit:100){data{slug}}}}}");
  REGIONS = (d.worldData.regions ?? []).map((r) => ({ slug: r.slug, servers: (r.servers?.data ?? []).map((x) => x.slug) }));
  return REGIONS;
}

async function rankedKills(enc) {
  const all = await countSlice(enc);
  if (all < CAP) return { at: Date.now(), count: all };
  let total = 0, capped = false;
  for (const r of await regions()) {
    const n = await countSlice(enc, r.slug);
    if (n < CAP) { total += n; continue; }
    for (const sv of r.servers) {
      const m = await countSlice(enc, r.slug, sv);
      total += m;
      if (m >= CAP) capped = true;
    }
  }
  return { at: Date.now(), count: Math.max(total, CAP), capped: capped || total < CAP };
}

async function deadly(enc, refs, size) {
  const cut = Math.max(1, Math.ceil(size * 0.2));
  const tally = {};
  let used = 0;
  for (const [code, fight] of refs.slice(0, 10)) {
    if (!canSpend()) break;
    try {
      const t = parse((await gql("query($c:String,$f:[Int]){reportData{report(code:$c){table(dataType:Deaths,fightIDs:$f)}}}", { c: code, f: [fight] })).reportData.report.table);
      const deaths = ((t.data ?? t).entries ?? []).filter((d) => d.type !== "Pet").sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0)).slice(0, cut);
      used++;
      for (const d of deaths) {
        const kb = d.killingBlow ?? d.ability;
        if (!kb?.name) continue;
        tally[kb.name] ??= { name: kb.name, icon: kb.abilityIcon ?? kb.icon ?? null, school: SCHOOLS[kb.type] ?? "chaos", deaths: 0 };
        tally[kb.name].deaths++;
      }
    } catch (e) {
      if (!quiet(e)) note(`deaths ${enc}`, e);
    }
  }
  if (!used) return null;
  return { at: Date.now(), wipes: used, cut, spells: Object.values(tally).sort((a, b) => b.deaths - a.deaths).slice(0, 5) };
}

const CRITTERS = /^(rat|spider|beetle|snake|squirrel|rabbit|hare|toad|frog|roach|cockroach|maggot|larva|deer|fawn|prairie dog|adder|chicken|cow|sheep|crab|moth|bat|owl|fox|mouse|skunk|chipmunk|bird|parrot|scorpid|cat|dog|wolf pup)$/i;
const encounterNPCs = (fights, encIds, names) => new Set(fights.filter((f) => encIds.has(f.encounterID)).flatMap((f) => (f.enemyNPCs ?? []).map((n) => names[n.gameID])));

function inRaid(fights, encIds) {
  const raid = fights.filter((f) => encIds.has(f.encounterID));
  if (!raid.length) return () => false;
  const zones = new Set(raid.map((f) => f.gameZone?.id).filter(Boolean));
  const from = Math.min(...raid.map((f) => f.startTime)) - 90 * 60e3, to = Math.max(...raid.map((f) => f.endTime));
  return (f) => f.startTime >= from && f.endTime <= to && (!zones.size || !f.gameZone || zones.has(f.gameZone.id));
}

async function trash(enc, reports, encIds) {
  for (const [code, fightID] of reports.slice(0, 4)) {
    if (!canSpend(150)) return null;
    try {
      const rep = (await gql(`query($c:String){reportData{report(code:$c){fights{id encounterID startTime endTime name gameZone{id} enemyNPCs{gameID instanceCount}} masterData{actors(type:"NPC"){gameID name}}}}}`, { c: code })).reportData.report;
      const fights = [...rep.fights].sort((a, b) => a.startTime - b.startTime);
      const boss = fights.find((f) => f.id === fightID);
      if (!boss) continue;
      const prev = fights.filter((f) => encIds.has(f.encounterID) && f.encounterID !== enc && f.endTime <= boss.startTime).pop();
      const start = prev ? prev.endTime : 0;
      const ok = inRaid(fights, encIds);
      const packs = fights.filter((f) => !f.encounterID && ok(f) && f.startTime >= start && f.endTime <= boss.startTime && f.endTime > f.startTime && f.name !== boss.name && !(prev && f.name === prev.name));
      if (!packs.length) continue;
      const names = Object.fromEntries(rep.masterData.actors.map((a) => [a.gameID, a.name]));
      const mobs = {};
      const adds = encounterNPCs(fights, encIds, names);
      for (const p of packs)
        for (const n of p.enemyNPCs ?? []) {
          const nm = names[n.gameID] ?? String(n.gameID);
          if (adds.has(nm) || CRITTERS.test(nm) || /^\d+$/.test(nm)) continue;
          mobs[nm] = (mobs[nm] ?? 0) + (n.instanceCount ?? 1);
        }
      let dmg = { dmg: [] };
      if (canSpend(100)) {
        const t = parse((await gql("query($c:String,$f:[Int]){reportData{report(code:$c){table(dataType:DamageTaken,viewBy:Ability,fightIDs:$f)}}}", { c: code, f: packs.map((p) => p.id) })).reportData.report.table);
        dmg = shareTable([(t.data ?? t).entries ?? []]);
      }
      return {
        at: Date.now(),
        packs: packs.length,
        mobs: Object.entries(mobs).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count),
        dmg: dmg.dmg.slice(0, 10),
      };
    } catch (e) {
      if (!quiet(e)) note(`trash ${enc}`, e);
    }
  }
  return { at: Date.now(), packs: 0, mobs: [], dmg: [] };
}

async function trashReport(c, code) {
  const rep = (await gql(`query($c:String){reportData{report(code:$c){fights{id encounterID kill startTime endTime name gameZone{id} enemyNPCs{gameID instanceCount}} masterData{actors(type:"NPC"){gameID name}}}}}`, { c: code })).reportData.report;
  const fights = [...rep.fights].sort((a, b) => a.startTime - b.startTime);
  const names = Object.fromEntries(rep.masterData.actors.map((a) => [a.gameID, a.name]));
  const bossNames = new Set(fights.filter((f) => f.encounterID).map((f) => f.name));
  const ok = inRaid(fights, c.encIds);
  const adds = encounterNPCs(fights, c.encIds, names);
  const mobs = {}, packs = [];
  fights.forEach((f, i) => {
    if (f.encounterID || f.endTime <= f.startTime || bossNames.has(f.name) || !ok(f)) return;
    const next = fights.slice(i + 1).find((x) => c.encIds.has(x.encounterID) && x.kill);
    const prevBoss = fights.slice(0, i).reverse().find((x) => c.encIds.has(x.encounterID));
    const leftover = prevBoss && f.startTime - prevBoss.endTime < 60e3;
    if (!next) return;
    packs.push(f.id);
    for (const n of f.enemyNPCs ?? []) {
      const nm = names[n.gameID] ?? String(n.gameID);
      if ((leftover && adds.has(nm)) || CRITTERS.test(nm) || /^\d+$/.test(nm)) continue;
      const m = (mobs[nm] ??= {});
      m[next.encounterID] = (m[next.encounterID] ?? 0) + (n.instanceCount ?? 1);
    }
  });
  const ab = {};
  if (packs.length && canSpend(120)) {
    const tbl = async (q) => parse((await gql(q, { c: code, f: packs })).reportData.report.table);
    try {
      const t = await tbl("query($c:String,$f:[Int]){reportData{report(code:$c){table(dataType:DamageTaken,viewBy:Ability,fightIDs:$f)}}}");
      for (const x of abilityRows((t.data ?? t).entries)) {
        const hits = (x.hitCount ?? 0) + (x.tickCount ?? 0);
        const max = Math.max(0, ...(x.hitdetails ?? []).map((h) => h.max ?? 0));
        const plain = (x.hitdetails ?? []).filter((h) => h.type === "Hit" || h.type === "Tick");
        const lo = plain.length ? Math.min(...plain.map((h) => h.min || Infinity)) : null, hi = plain.length ? Math.max(...plain.map((h) => h.max || 0)) : null;
        for (const src of x.sources ?? []) {
          if (!mobs[src.name]) continue;
          (ab[src.name] ??= {})[x.name] = { name: x.name, id: x.guid ?? null, icon: x.abilityIcon ?? null, school: SCHOOLS[x.type] ?? "chaos", avg: hits ? Math.round(x.total / hits) : null, max: max || null, lo: Number.isFinite(lo) ? lo : null, hi: hi || null };
        }
      }
    } catch (e) { if (!quiet(e)) note(`trash dmg ${code}`, e); }
    if (canSpend(80)) try {
      const t = await tbl("query($c:String,$f:[Int]){reportData{report(code:$c){table(dataType:Casts,hostilityType:Enemies,viewBy:Source,fightIDs:$f)}}}");
      for (const src of (t.data ?? t).entries ?? []) {
        if (!mobs[src.name]) continue;
        for (const a of src.abilities ?? src.entries ?? []) {
          const m = (ab[src.name] ??= {});
          if (!a.name || m[a.name] || /^(melee|attack|auto shot|shoot)$/i.test(a.name)) continue;
          m[a.name] = { name: a.name, id: a.guid ?? null, icon: a.abilityIcon ?? null, school: SCHOOLS[a.type] ?? "chaos", avg: null, max: null, cast: true };
        }
      }
    } catch (e) { if (!quiet(e)) note(`trash casts ${code}`, e); }
  }
  return { mobs, ab, packs: packs.length };
}

function mergeTrash(reps) {
  const list = Object.values(reps).filter((r) => r.packs);
  const n = list.length, out = {};
  for (const r of list) for (const [nm, encs] of Object.entries(r.mobs)) {
    const m = (out[nm] ??= { seen: 0, by: {}, counts: [], abilities: {} });
    m.seen++;
    m.counts.push(Object.values(encs).reduce((a, b) => a + b, 0));
    for (const e of Object.keys(encs)) m.by[e] = (m.by[e] ?? 0) + 1;
    for (const a of Object.values(r.ab?.[nm] ?? {})) {
      const k = akey(a.name, a.id), cur = m.abilities[k];
      if (!cur || (a.avg && !cur.avg)) m.abilities[k] = cur && ascii(cur.name) && !ascii(a.name) ? { ...a, name: cur.name } : a;
      else if (!ascii(cur.name) && ascii(a.name)) cur.name = a.name;
    }
  }
  const mobs = {};
  for (const [nm, m] of Object.entries(out)) {
    if ((n >= 4 && m.seen < 2) || !ascii(nm)) continue;
    const ranked = Object.entries(m.by).sort((a, b) => b[1] - a[1]);
    const encs = ranked.filter(([, k]) => k >= Math.max(1, m.seen * 0.34)).map(([e]) => +e);
    const cs = m.counts.sort((a, b) => a - b);
    mobs[nm] = { count: cs[cs.length >> 1], enc: +ranked[0][0], encs, seen: m.seen, abilities: Object.values(m.abilities).filter((a) => ascii(a.name)) };
  }
  return { reports: n, mobs };
}

const CUES = { 251084: ["Fireball", "Bellowing Roar"], 3349: ["Wild Form"] };
const CUE_FIRST = { 251084: "Phase 1", 3349: "Phase 1" };
const CUE_NAMES = { 251084: ["Phase 2 (she flies)", "Phase 3 (she lands)"], 3349: ["Phase 2 (45%, Wild Form)"] };
// bosses that swap forms: shown as a strip of forms instead of separate rows
const FORMS = { 3349: ["Spider Form", "Dread Raven Form", "Thunder Lizard Form"] };

const ADD_WAVES = new Set([3339]);

async function killCasts(code, fight, enc) {
  const r = (await gql(`query($c:String,$f:[Int]){reportData{report(code:$c){
    fights(fightIDs:$f){id startTime endTime enemyNPCs{id instanceCount}}
    masterData{abilities{gameID name icon type} actors(type:"NPC"){id name subType}}}}}`, { c: code, f: [fight] })).reportData.report;
  const f = r.fights?.[0];
  if (!f) return null;
  const events = [];
  let start = f.startTime;
  for (let i = 0; i < 6 && start != null && canSpend(80); i++) {
    const e = (await gql("query($c:String,$f:[Int],$s:Float,$e:Float){reportData{report(code:$c){events(dataType:Casts,hostilityType:Enemies,fightIDs:$f,startTime:$s,endTime:$e,limit:5000){data nextPageTimestamp}}}}",
      { c: code, f: [fight], s: start, e: f.endTime })).reportData.report.events;
    events.push(...(parse(e.data) ?? []));
    start = e.nextPageTimestamp ?? null;
  }
  const ab = Object.fromEntries((r.masterData.abilities ?? []).map((a) => [a.gameID, a]));
  const actors = Object.fromEntries((r.masterData.actors ?? []).map((a) => [a.id, a.name]));
  const rows = {};
  const begins = {};
  for (const ev of events) {
    if (ev.type === "begincast") { const a = ab[ev.abilityGameID]; if (a) (begins[a.name] ??= []).push((ev.timestamp - f.startTime) / 1000); continue; }
    if (ev.type !== "cast") continue;
    const a = ab[ev.abilityGameID];
    if (!a || /^(melee|attack|auto shot|shoot)$/i.test(a.name) || /^\[DNT\]/i.test(a.name)) continue;
    const row = (rows[a.name] ??= { name: a.name, id: a.gameID, icon: a.icon, school: SCHOOLS[a.type] ?? "chaos", src: actors[ev.sourceID] ?? null, raw: [] });
    row.raw.push((ev.timestamp - f.startTime) / 1000);
  }
  for (const row of Object.values(rows)) {
    const t = [];
    let last = -99;
    for (const x of row.raw.sort((a, b) => a - b)) { if (x - last > 1.5) t.push(x); last = x; }
    row.times = t;
    delete row.raw;
    if (begins[row.name]) row.begin = begins[row.name].sort((a, b) => a - b);
  }
  let waves = null;
  if (ADD_WAVES.has(enc)) {
    const sub = Object.fromEntries((r.masterData.actors ?? []).map((a) => [a.id, a.subType]));
    const addIds = (f.enemyNPCs ?? []).map((n) => n.id).filter((id) => sub[id] !== "Boss");
    for (const row of Object.values(rows)) if (row.src && addIds.some((id) => actors[id] === row.src)) delete rows[row.name];
    if (addIds.length) {
      const first = {};
      const seen = (ev) => { if (!addIds.includes(ev.sourceID)) return; const k = `${ev.sourceID}:${ev.sourceInstance ?? 0}`; const t = (ev.timestamp - f.startTime) / 1000; if (first[k] == null || t < first[k][0]) first[k] = [t, actors[ev.sourceID]]; };
      events.forEach(seen);
      let st = f.startTime;
      for (let i = 0; i < 6 && st != null && canSpend(80); i++) {
        const e = (await gql("query($c:String,$f:[Int],$s:Float,$e:Float,$x:String){reportData{report(code:$c){events(dataType:DamageDone,hostilityType:Enemies,fightIDs:$f,startTime:$s,endTime:$e,filterExpression:$x,limit:5000){data nextPageTimestamp}}}}",
          { c: code, f: [fight], s: st, e: f.endTime, x: `source.id in (${addIds.join(",")})` })).reportData.report.events;
        (parse(e.data) ?? []).forEach(seen);
        st = e.nextPageTimestamp ?? null;
      }
      waves = [];
      for (const [t, name] of Object.values(first).sort((a, b) => a[0] - b[0])) {
        let w = waves[waves.length - 1];
        if (!w || t - w.t > 10) waves.push(w = { t, mobs: {} });
        w.mobs[name] = (w.mobs[name] ?? 0) + 1;
      }
    }
  }
  return { len: (f.endTime - f.startTime) / 1000, rows, waves };
}

function splitPhases(enc, k) {
  const cues = CUES[enc];
  const bounds = [0];
  const names = [CUE_FIRST[enc] ?? "Full fight"];
  if (cues) cues.forEach((c, i) => { const r = k.rows[c], t0 = r?.times?.[0], b0 = r?.begin?.find((b) => t0 == null || (b <= t0 && t0 - b < 30)), t = b0 ?? t0; if (t != null && t > bounds[bounds.length - 1] + 2) { bounds.push(t); names.push(CUE_NAMES[enc][i]); } });
  bounds.push(k.len);
  return names.map((name, i) => ({ name, start: bounds[i], len: bounds[i + 1] - bounds[i],
    rows: Object.values(k.rows).map((r) => ({ ...r, times: r.times.filter((t) => t >= bounds[i] && t < bounds[i + 1]).map((t) => t - bounds[i]) })).filter((r) => r.times.length) }));
}

const fmtT = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`;
const median = (a) => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

async function typicalTimeline(enc, refs) {
  const kills = [];
  for (const [code, fight] of refs.slice(0, 5)) {
    if (!canSpend(150)) break;
    try { const k = await killCasts(code, fight, enc); if (k && Object.keys(k.rows).length) kills.push(k); } catch (e) { if (!quiet(e)) note(`typical ${enc}`, e); }
  }
  if (!kills.length) return null;
  const n = kills.length, need = Math.ceil(n / 2);
  const split = kills.map((k) => splitPhases(enc, k));
  const phaseNames = [...new Set(split.flat().map((p) => p.name))];
  const phases = [];
  for (const name of phaseNames) {
    const segs = split.map((s) => s.find((p) => p.name === name)).filter(Boolean);
    if (segs.length < need) continue;
    const byName = {};
    for (const seg of segs) for (const r of seg.rows) { const b = (byName[akey(r.name, r.id)] ??= { meta: r, lists: [] }); if (!ascii(b.meta.name) && ascii(r.name)) b.meta = r; b.lists.push(r.times); }
    const rows = [];
    for (const { meta, lists } of Object.values(byName)) {
      if (lists.length < need) continue;
      const times = [];
      for (let i = 0; i < 200; i++) {
        const vals = lists.map((l) => l[i]).filter((v) => v != null);
        if (vals.length < need) break;
        times.push(Math.round(median(vals) * 10) / 10);
      }
      if (times.length && ascii(meta.name)) rows.push({ name: meta.name, id: meta.id, icon: meta.icon, school: meta.school, src: meta.src, times, seen: lists.length });
    }
    if (phases.length === 0 && kills.some((k) => k.waves?.length)) {
      const wl = kills.map((k) => k.waves ?? []);
      const times = [], comp = [];
      for (let i = 0; i < 40; i++) {
        const vals = wl.map((w) => w[i]?.t).filter((v) => v != null);
        if (vals.length < need) break;
        times.push(Math.round(median(vals) * 10) / 10);
        const w = wl.find((x) => x[i])[i];
        comp.push(`${fmtT(times[i])} ${Object.entries(w.mobs).map(([m, c]) => c > 1 ? `${m} x${c}` : m).join(", ")}`);
      }
      if (times.length) rows.push({ name: "Adds", id: null, icon: null, school: "physical", src: null, times, seen: n, note: comp.join(" / ") });
    }
    let forms = null;
    if (FORMS[enc]) {
      const fset = new Set(FORMS[enc]);
      const seqs = segs.map((seg) => seg.rows.filter((r) => fset.has(r.name)).flatMap((r) => r.times.map((t) => [r.name, t])).sort((a, b) => a[1] - b[1]));
      forms = [];
      for (let i = 0; i < 20; i++) {
        const at = seqs.map((q) => q[i]).filter(Boolean);
        if (at.length < need) break;
        const count = {};
        at.forEach(([nm]) => { count[nm] = (count[nm] ?? 0) + 1; });
        const order = Object.entries(count).sort((a, b) => b[1] - a[1]);
        const r0 = segs.flatMap((s) => s.rows).find((r) => r.name === order[0][0]);
        forms.push({ name: order[0][0], icon: r0?.icon ?? null, t: Math.round(median(at.map((x) => x[1])) * 10) / 10, seen: order[0][1], of: at.length, alt: order.slice(1).map(([nm, c]) => `${nm} ${c}/${at.length}`).join(", ") });
      }
      if (!forms.length) forms = null;
      for (let i = rows.length - 1; i >= 0; i--) if (fset.has(rows[i].name)) rows.splice(i, 1);
    }
    rows.sort((a, b) => a.times[0] - b.times[0]);
    phases.push({ name, start: Math.round(median(segs.map((x) => x.start))), len: Math.round(median(segs.map((x) => x.len))), rows: rows.slice(0, 16), ...(forms ? { forms } : {}) });
  }
  return { at: Date.now(), kills: n, len: Math.round(median(kills.map((k) => k.len))), phases };
}

async function logTimeline(enc, refs, dmgRows, extra = []) {
  for (const [code, fight] of refs.slice(0, 3)) {
    if (!canSpend(150)) return null;
    try {
      const r = (await gql(`query($c:String,$f:[Int]){reportData{report(code:$c){
        fights(fightIDs:$f){id startTime endTime phaseTransitions{id startTime}}
        phases{encounterID phases{id name}}
        masterData{abilities{gameID name icon type} actors(type:"NPC"){id name}}}}}`, { c: code, f: [fight] })).reportData.report;
      const f = r.fights?.[0];
      if (!f) continue;
      const events = [];
      let start = f.startTime;
      for (let i = 0; i < 6 && start != null && canSpend(100); i++) {
        const e = (await gql("query($c:String,$f:[Int],$s:Float,$e:Float){reportData{report(code:$c){events(dataType:Casts,hostilityType:Enemies,fightIDs:$f,startTime:$s,endTime:$e,limit:5000){data nextPageTimestamp}}}}",
          { c: code, f: [fight], s: start, e: f.endTime })).reportData.report.events;
        events.push(...(parse(e.data) ?? []));
        start = e.nextPageTimestamp ?? null;
      }
      const ab = Object.fromEntries((r.masterData.abilities ?? []).map((a) => [a.gameID, a]));
      const actors = Object.fromEntries((r.masterData.actors ?? []).map((a) => [a.id, a.name]));
      const casts = {};
      for (const ev of events) {
        if (ev.type !== "cast" && ev.type !== "begincast") continue;
        const a = ab[ev.abilityGameID];
        if (!a || /^(melee|attack|auto shot|shoot)$/i.test(a.name)) continue;
        const key = a.name;
        const row = (casts[key] ??= { name: a.name, id: a.gameID, icon: a.icon, school: SCHOOLS[a.type] ?? "chaos", src: actors[ev.sourceID] ?? null, begin: {}, cast: [] });
        const t = Math.round((ev.timestamp - f.startTime) / 100) / 10;
        if (ev.type === "begincast") row.begin[ev.sourceID + ":" + Math.round(t)] = t;
        else row.cast.push(t);
      }
      const rows = Object.values(casts).map((c) => {
        const times = c.cast.length ? c.cast : Object.values(c.begin);
        const uniq = [...new Set(times.map((t) => Math.round(t)))].sort((a, b) => a - b);
        return { name: c.name, id: c.id, icon: c.icon, school: c.school, src: c.src, times: uniq };
      }).filter((c) => c.times.length && c.times.length <= 120).sort((a, b) => a.times[0] - b.times[0]);
      const have = new Set(rows.map((x) => x.name));
      const missing = (dmgRows ?? []).filter((x) => x.id > 0 && !x.name.startsWith("Melee") && !have.has(x.name) && x.pct >= 0.5).slice(0, 4);
      const ANCHOR = { 251084: 18392 };
      const firstCast = async (cc, ff, fs, aid) => {
        const e = (await gql("query($c:String,$f:[Int],$x:String){reportData{report(code:$c){events(dataType:Casts,hostilityType:Enemies,fightIDs:$f,filterExpression:$x,limit:1){data}}}}", { c: cc, f: [ff], x: `ability.id = ${aid}` })).reportData.report.events;
        const ev = (parse(e.data) ?? [])[0];
        return ev ? (ev.timestamp - fs) / 1000 : null;
      };
      const base = ANCHOR[enc] ? rows.find((x) => x.id === ANCHOR[enc])?.times?.[0] ?? null : 0;
      for (const m of missing) {
        for (const [cc, ff] of [...refs.slice(0, 4), ...extra.slice(0, 8)]) {
          if (!canSpend(100)) break;
          try {
            const fr = cc === code && ff === fight ? f : (await gql("query($c:String,$f:[Int]){reportData{report(code:$c){fights(fightIDs:$f){startTime endTime}}}}", { c: cc, f: [ff] })).reportData.report.fights?.[0];
            if (!fr) continue;
            const e = (await gql("query($c:String,$f:[Int],$s:Float,$e:Float,$x:String){reportData{report(code:$c){events(dataType:DamageDone,hostilityType:Enemies,fightIDs:$f,startTime:$s,endTime:$e,filterExpression:$x,limit:3000){data}}}}", { c: cc, f: [ff], s: fr.startTime, e: fr.endTime, x: `ability.id in (${m.id}, ${m.id === 1297588 ? 1297517 : m.id})` })).reportData.report.events;
            const hits = (parse(e.data) ?? []).map((ev) => (ev.timestamp - fr.startTime) / 1000).sort((x, y) => x - y);
            if (!hits.length) continue;
            let shift = 0;
            if (ANCHOR[enc] && base != null && !(cc === code && ff === fight)) {
              const a0 = await firstCast(cc, ff, fr.startTime, ANCHOR[enc]);
              if (a0 == null) continue;
              shift = base - a0;
            }
            const times = [];
            let last = -99;
            for (const t of hits) { if (t - last > 6) times.push(Math.round(t + shift)); last = t; }
            rows.push({ name: m.name, id: m.id, icon: m.icon, school: m.school, src: null, times: times.filter((t) => t >= 0), hitTimed: true, other: !(cc === code && ff === fight) });
            break;
          } catch (err) { if (!quiet(err)) note(`timeline hits ${enc}`, err); }
        }
      }
      rows.sort((a, b) => a.times[0] - b.times[0]);
      const names = Object.fromEntries((r.phases ?? []).filter((p) => p.encounterID === enc).flatMap((p) => p.phases.map((x) => [x.id, x.name])));
      const phases = (f.phaseTransitions ?? []).map((p) => ({ id: p.id, name: names[p.id] ?? `Phase ${p.id}`, t: Math.round((p.startTime - f.startTime) / 1000) }));
      if (!rows.length) continue;
      return { at: Date.now(), from: [code, fight], len: Math.round((f.endTime - f.startTime) / 1000), phases, rows: rows.slice(0, 18) };
    } catch (e) {
      if (!quiet(e)) note(`timeline ${enc}`, e);
    }
  }
  return null;
}

const AN_STEPS = [3, 20];
const AN_KEEP = 60;

function presses(events, src, t0, ab, used) {
  const open = {}, out = [];
  for (const e of events) {
    if (e.sourceID !== src) continue;
    if (e.type === "begincast") { open[e.abilityGameID] = e.timestamp; continue; }
    if (e.type !== "cast") continue;
    const b = open[e.abilityGameID];
    delete open[e.abilityGameID];
    const at = b != null && e.timestamp - b < 15000 ? b : e.timestamp;
    const t = Math.round((at - t0) / 100) / 10, d = Math.round((e.timestamp - at) / 100) / 10;
    if (t < -5) continue;
    out.push(d > 0 ? [t, e.abilityGameID, d] : [t, e.abilityGameID]);
    if (ab[e.abilityGameID]) used[e.abilityGameID] = ab[e.abilityGameID];
  }
  return out;
}

async function fightData(code, fight, details) {
  const q = `query($c:String,$f:[Int],$s:Float){reportData{report(code:$c){fights(fightIDs:$f){id startTime endTime} masterData{actors(type:"Player"){id name subType} abilities{gameID name icon}} casts:events(fightIDs:$f,dataType:Casts,hostilityType:Friendlies,limit:10000,startTime:$s){data nextPageTimestamp} ci:events(fightIDs:$f,dataType:CombatantInfo,limit:100){data}${details ? " playerDetails(fightIDs:$f)" : ""}}}}`;
  let d = (await gql(q, { c: code, f: [fight] })).reportData.report;
  const f = d.fights[0], events = [...d.casts.data];
  let next = d.casts.nextPageTimestamp;
  for (let i = 0; next && i < 4 && canSpend(AN_KEEP); i++) {
    const p = (await gql(`query($c:String,$f:[Int],$s:Float){reportData{report(code:$c){events(fightIDs:$f,dataType:Casts,hostilityType:Friendlies,limit:10000,startTime:$s){data nextPageTimestamp}}}}`, { c: code, f: [fight], s: next })).reportData.report.events;
    events.push(...p.data);
    next = p.nextPageTimestamp;
  }
  const ab = Object.fromEntries((d.masterData.abilities ?? []).map((a) => [a.gameID, [a.name, a.icon]]));
  const tal = Object.fromEntries((d.ci.data ?? []).map((e) => [e.sourceID, (e.talentTree ?? []).map((x) => [x.id, x.rank])]));
  const trink = Object.fromEntries((d.ci.data ?? []).map((e) => [e.sourceID, (e.gear ?? []).slice(12, 14).map((g) => g?.icon).filter((i) => i && !/questionmark/.test(i))]));
  const gear = Object.fromEntries((d.ci.data ?? []).map((e) => [e.sourceID, [12, 13, 15, 16, 17].map((i) => [e.gear?.[i], i]).filter(([g]) => g?.id > 0).map(([g, i]) => [g.id, g.icon, i])]));
  return { start: f.startTime, dur: Math.round((f.endTime - f.startTime) / 1000), actors: d.masterData.actors, events, ab, tal, trink, gear, pd: details ? parse(d.playerDetails)?.data?.playerDetails : null };
}

// buffs a player put on themselves that come and go on their own: procs like Clearcasting, Flurry, Holy Strength.
// a buff they also pressed a button for is a cooldown, and anything that lasts over a minute is a flask, food, armor or raid buff
function procSpans(events, t0, end, pressed) {
  const open = {}, spans = {};
  for (const e of events) {
    if (e.sourceID !== e.targetID) continue;
    const id = e.abilityGameID, t = (e.timestamp - t0) / 1000;
    if (e.type === "applybuff") open[id] = t;
    else if (e.type === "removebuff") { (spans[id] ??= []).push([open[id] ?? 0, t]); delete open[id]; }
  }
  for (const [id, a] of Object.entries(open)) (spans[id] ??= []).push([a, end]);
  const out = [];
  for (const [id, list] of Object.entries(spans)) {
    if (pressed.has(+id) || list.some(([a, b]) => b - a > 60)) continue;
    for (const [a, b] of list) out.push([+id, Math.round(Math.max(0, a) * 10) / 10, Math.round((b - Math.max(0, a)) * 10) / 10]);
  }
  return out.sort((x, y) => x[1] - y[1]).slice(0, 800);
}

const PROC_COST = [];
async function fillProcs(entries, sp) {
  const byFight = {};
  for (const p of entries) if (!p.procs && p.src != null) (byFight[`${p.code}:${p.fight}`] ??= []).push(p);
  let n = 0;
  for (const [ref, list] of Object.entries(byFight)) {
    if (!canSpend(AN_KEEP)) return false;
    const [code, fid] = [ref.split(":")[0], +ref.split(":")[1]];
    const srcs = [...new Set(list.map((p) => p.src))];
    const b0 = budget.left;
    try {
      const r = (await gql(`query($c:String,$f:[Int]){reportData{report(code:$c){fights(fightIDs:$f){startTime endTime} masterData{abilities{gameID name icon}} ${srcs.map((x) => `p${x}:events(fightIDs:$f,dataType:Buffs,sourceID:${x},targetID:${x},limit:5000){data}`).join(" ")}}}}`, { c: code, f: [fid] })).reportData.report;
      const f = r.fights[0], ab = Object.fromEntries((r.masterData.abilities ?? []).map((a) => [a.gameID, [a.name, a.icon]]));
      for (const p of list) {
        p.procs = procSpans(r[`p${p.src}`]?.data ?? [], f.startTime, (f.endTime - f.startTime) / 1000, new Set(p.casts.map((x) => x[1])));
        for (const [id] of p.procs) if (ab[id]) sp.abilities[id] = ab[id];
      }
      n++;
      PROC_COST.push(b0 - budget.left);
    } catch (e) {
      if (/database points|^429/.test(String(e.message))) return false;
      if (!quiet(e)) note("procs", e);
      for (const p of list) p.procs = [];
    }
  }
  return true;
}

const specKey = (cls, spec) => `${cls}-${String(spec).replace(/\s/g, "")}`;
const anFile = (enc, key) => `${DIR}/an/${enc}/${key}.json`;

async function guildKills(gid, zid, cache) {
  if (cache[zid]) return cache[zid];
  const out = [];
  for (let page = 1; page < 10; page++) {
    const r = (await gql(`query($g:Int,$z:Int,$p:Int,$s:Float){reportData{reports(guildID:$g,zoneID:$z,page:$p,limit:25,startTime:$s){has_more_pages data{code startTime fights(killType:Kills){id encounterID}}}}}`, { g: gid, z: zid, p: page, s: SINCE })).reportData.reports;
    for (const rep of r.data) for (const f of rep.fights) out.push([f.encounterID, rep.code, f.id, rep.startTime]);
    if (!r.has_more_pages || !r.data.length) break;
  }
  return (cache[zid] = out);
}

function grab(F, src, sp) {
  const used = {};
  const casts = presses(F.events, src, F.start, F.ab, used);
  const ti = F.trink[src] ?? [];
  for (const [, id] of casts) if (ti.includes(F.ab[id]?.[1])) sp.trinkets[id] = 1;
  Object.assign(sp.abilities, used);
  return casts;
}

const itemMap = {}, itemMulti = {};
async function analyze(c, gid, st, want, classes, kcache, mode = null) {
  const guildOnly = mode === true || mode === "guild", procsOnly = typeof mode === "string" && mode.startsWith("procs");
  const now = () => Date.now();
  const enc = c.enc;
  let cut = false;
  const idx = load(`${DIR}/an/${enc}.json`, null);
  const specs = {};
  if (idx?.v === 2) for (const [k, m] of Object.entries(idx.specs)) specs[k] = { cls: m.cls, spec: m.spec, role: m.role, ...load(anFile(enc, k), {}) };
  for (const cl of classes) for (const sp of cl.specs) {
    const role = /^(Restoration|Holy|Discipline)$/.test(sp.slug) ? "healers" : /^(Protection|Guardian)$/.test(sp.slug) ? "tanks" : "dps";
    specs[specKey(cl.name, sp.slug)] ??= { cls: cl.name, spec: sp.slug, role };
  }
  for (const sp of Object.values(specs)) { sp.top ??= []; sp.guild ??= []; sp.abilities ??= {}; sp.trinkets ??= {}; }
  if (st.gv !== 2 && st.gv !== 3) { st.best = {}; st.seen = []; st.gAt = 0; }
  if (st.gv !== 3) { st.seen = []; st.gAt = 0; st.gv = 3; }

  // guild: each player's best parse per spec, from guild kills not looked at yet
  if (!procsOnly && (guildOnly || now() - (st.gAt ?? 0) > DAY)) {
    const kills = (await guildKills(gid, c.z.id, kcache)).filter((k) => k[0] === enc && !st.seen.includes(`${k[1]}:${k[2]}`));
    const byRep = {};
    for (const [, code, fid, t] of kills) (byRep[code] ??= { t, f: [] }).f.push(fid);
    for (const [code, { t, f }] of Object.entries(byRep)) {
      if (!canSpend(AN_KEEP)) { cut = true; break; }
      try {
        const rr = (await gql(`query($c:String,$f:[Int]){reportData{report(code:$c){d:rankings(fightIDs:$f) h:rankings(fightIDs:$f,playerMetric:hps)}}}`, { c: code, f })).reportData.report;
        const D = parse(rr.d), H = parse(rr.h);
        const rows = [];
        for (const fr of D?.data ?? []) for (const [role, grp] of Object.entries(fr.roles ?? {})) if (role !== "healers") for (const ch of grp.characters ?? []) rows.push([fr, role, ch]);
        for (const fr of H?.data ?? []) for (const ch of fr.roles?.healers?.characters ?? []) rows.push([fr, "healers", ch]);
        for (const [fr, role, ch] of rows) {
          if (!ch.name || !ch.class || !ch.spec) continue;
          const key = specKey(ch.class, ch.spec), id = `${ch.name}|${key}`, pct = ch.rankPercent ?? -1, amount = Math.round(ch.amount ?? 0), cur = st.best[id];
          if (!cur || pct > cur.pct || (pct === cur.pct && amount > cur.amount)) st.best[id] = { name: ch.name, key, role, pct, amount, rank: ch.rank ?? null, of: ch.outOf ?? null, metric: role === "healers" ? "hps" : "dps", code, fight: fr.fightID, when: t };
        }
        for (const fid of f) st.seen.push(`${code}:${fid}`);
      } catch (e) {
        if (!quiet(e)) note(`analyze guild ${enc}`, e);
        // try again next run; a report that keeps failing (deleted, private) is skipped after 3 tries
        st.fail ??= {};
        if ((st.fail[code] = (st.fail[code] ?? 0) + 1) >= 3) for (const fid of f) st.seen.push(`${code}:${fid}`);
        cut = true; break;
      }
    }
    if (!cut) st.gAt = now();
  }
  const need = {};
  for (const b of Object.values(st.best)) {
    const sp = specs[b.key];
    if (!sp) continue;
    const have = sp.guild.find((g) => g.name === b.name);
    if (have && have.code === b.code && have.fight === b.fight) { have.pct = b.pct; have.amount = b.amount; have.rank = b.rank; have.of = b.of; continue; }
    (need[`${b.code}:${b.fight}`] ??= []).push(b);
  }
  for (const [ref, list] of Object.entries(need)) {
    if (!canSpend(AN_KEEP)) { cut = true; break; }
    const [code, fid] = [ref.split(":")[0], +ref.split(":")[1]];
    try {
      const F = await fightData(code, fid, false);
      for (const b of list) {
        const me = F.actors.find((a) => a.name === b.name), sp = specs[b.key];
        if (!me) continue;
        sp.guild = sp.guild.filter((g) => g.name !== b.name);
        sp.guild.push({ name: b.name, src: me.id, gear: F.gear[me.id] ?? [], when: b.when, dur: F.dur, code, fight: fid, pct: b.pct, amount: b.amount, rank: b.rank, of: b.of, metric: b.metric, talents: F.tal[me.id] ?? [], casts: grab(F, me.id, sp) });
      }
    } catch (e) { if (!quiet(e)) note(`analyze guild fight ${enc}`, e); }
  }

  // top parses per spec, keeping the ones already fetched
  const filling = (st.n ?? 0) < want;
  for (const sp of guildOnly || procsOnly ? [] : Object.values(specs)) {
    // resuming a fill: skip specs that already have what they need
    if (filling && sp.ranked != null && sp.top.length >= Math.min(want, sp.ranked)) continue;
    if (!canSpend(AN_KEEP)) { cut = true; break; }
    const metric = sp.role === "healers" ? "hps" : "dps";
    let list;
    try {
      const R = (await gql(`query($e:Int,$c:String,$s:String){worldData{encounter(id:$e){characterRankings(className:$c,specName:$s,metric:${metric})}}}`, { e: enc, c: sp.cls, s: sp.spec })).worldData.encounter.characterRankings;
      const RR = parse(R);
      list = RR?.rankings ?? [];
      sp.count = RR?.count ?? sp.count ?? null;
    } catch (e) { note(`analyze rank ${enc}`, e); continue; }
    const seen = new Set(), target = [], size = Math.min(AN_STEPS[1], Math.max(want, sp.top.length));
    for (const x of list) { if (seen.has(x.report.code)) continue; seen.add(x.report.code); target.push(x); if (target.length >= size) break; }
    sp.ranked = new Set(list.map((x) => x.report.code)).size;
    const next = [];
    for (const x of target) {
      const have = sp.top.find((t) => t.code === x.report.code && t.fight === x.report.fightID && t.name === x.name);
      const pos = list.indexOf(x) + 1;
      if (have) { have.amount = Math.round(x.amount); have.rank = pos; next.push(have); continue; }
      if (!canSpend(AN_KEEP)) { cut = true; break; }
      try {
        const F = await fightData(x.report.code, x.report.fightID, false);
        const me = F.actors.find((a) => a.name === x.name);
        if (!me) continue;
        next.push({ name: x.name, rank: pos, gear: F.gear[me.id] ?? [], server: x.server?.name ?? null, region: x.server?.region ?? null, guild: x.guild?.name ?? null, amount: Math.round(x.amount), metric, dur: Math.round(x.duration / 1000), code: x.report.code, fight: x.report.fightID, src: me.id, talents: F.tal[me.id] ?? [], casts: grab(F, me.id, sp) });
      } catch (e) { if (!quiet(e)) note(`analyze top ${enc}`, e); }
    }
    if (next.length >= Math.min(sp.top.length, target.length) || !cut) sp.top = next;
    if (cut) break;
  }

  // procs: Sonder's players first, then the top parses
  if (!guildOnly) {
    let ok = true;
    for (const sp of Object.values(specs)) if (ok) ok = await fillProcs(sp.guild, sp);
    if (mode !== "procs-guild") for (const sp of Object.values(specs)) if (ok) ok = await fillProcs(sp.top, sp);
    st.pv = Object.values(specs).every((sp) => [...sp.guild, ...sp.top].every((p) => p.procs || p.src == null)) ? 1 : 0;
    st.pg = Object.values(specs).every((sp) => sp.guild.every((p) => p.procs || p.src == null)) ? 1 : 0;
  }

  fs.mkdirSync(`${DIR}/an/${enc}`, { recursive: true });
  const index = { v: 2, at: Date.now(), enc, specs: {} };
  for (const [k, sp] of Object.entries(specs)) {
    const usedIds = new Set([...sp.top, ...sp.guild].flatMap((p) => [...p.casts.map((x) => x[1]), ...(p.procs ?? []).map((x) => x[0])]));
    sp.abilities = Object.fromEntries(Object.entries(sp.abilities).filter(([id]) => usedIds.has(+id)));
    fs.writeFileSync(anFile(enc, k), JSON.stringify({ top: sp.top, guild: sp.guild, abilities: sp.abilities, trinkets: sp.trinkets, count: sp.count ?? null, ranked: sp.ranked ?? null }));
    index.specs[k] = { cls: sp.cls, spec: sp.spec, role: sp.role, top: sp.top.length, ranked: sp.ranked ?? null, guild: sp.guild.map((g) => ({ name: g.name, pct: g.pct ?? null, amount: g.amount ?? null })) };
  }
  fs.writeFileSync(`${DIR}/an/${enc}.json`, JSON.stringify(index));
  // which trinket or weapon a spell comes from: an item every caster has equipped and most wearers use
  const by = {}, icon = {}, wear = {};
  for (const sp of Object.values(specs)) {
    for (const [id, a] of Object.entries(sp.abilities)) icon[id] = a[1];
    for (const p of [...sp.top, ...sp.guild]) {
      if (!p.gear?.length || p.gear[0].length < 3) continue;
      for (const g of p.gear) wear[g[0]] = (wear[g[0]] ?? 0) + 1;
      for (const id of new Set(p.casts.map((x) => x[1]))) { (by[id] ??= []).push(p.gear); (by[id].cls ??= new Set()).add(sp.cls); }
    }
  }
  for (const [id, gears] of Object.entries(by)) {
    let common = gears[0].map((g) => g[0]);
    for (const g of gears.slice(1)) common = common.filter((x) => g.some((y) => y[0] === x));
    common = common.filter((x) => gears.length / wear[x] >= 0.6);
    if (gears.length >= 2 && common.length === 1) { itemMap[id] = common[0]; itemMulti[id] = gears.cls.size > 1 ? 1 : 0; }
    else { const hit = gears.length <= 2 && gears[0].find((g) => g[2] <= 13 && g[1] && g[1] === icon[id]); if (hit) { itemMap[id] = hit[0]; itemMulti[id] = 1; } }
  }
  const full = Object.values(specs).every((sp) => sp.top.length >= Math.min(want, sp.ranked ?? want));
  return { cut: cut || !full };
}

function csvRows(text) {
  const rows = [];
  let row = [], cur = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; }
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") { row.push(cur); cur = ""; }
    else if (ch === "\n") { row.push(cur); rows.push(row); row = []; cur = ""; }
    else if (ch !== "\r") cur += ch;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  const [head, ...body] = rows;
  return body.filter((r) => r.length === head.length).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]])));
}

async function talentData(prev) {
  const builds = await (await fetch("https://wago.tools/api/builds")).json();
  const ver = builds.wowf?.[0]?.version;
  if (!ver || prev?.build === ver) return null;
  const csv = async (t) => {
    const r = await fetch(`https://wago.tools/db2/${t}/csv?build=${ver}`);
    if (!r.ok) throw new Error(`${t} ${r.status}`);
    return csvRows(await r.text());
  };
  const [nodes, links, entries, defs, edges] = [await csv("TraitNode"), await csv("TraitNodeXTraitNodeEntry"), await csv("TraitNodeEntry"), await csv("TraitDefinition"), await csv("TraitEdge")];
  const entry = Object.fromEntries(entries.map((e) => [e.ID, e]));
  const def = Object.fromEntries(defs.map((d) => [d.ID, d]));
  const trees = {}, spells = new Set();
  const byNode = {};
  for (const l of links) (byNode[l.TraitNodeID] ??= []).push(l);
  for (const n of nodes) {
    const es = (byNode[n.ID] ?? []).sort((a, b) => +a._Index - +b._Index).map((l) => entry[l.TraitNodeEntryID]).filter(Boolean);
    if (!es.length) continue;
    const d = def[es[0].TraitDefinitionID];
    const spell = +(d?.SpellID ?? 0);
    if (spell) spells.add(spell);
    (trees[n.TraitTreeID] ??= { nodes: [], edges: [] }).nodes.push({ id: +n.ID, x: +n.PosX, y: +n.PosY, e: es.map((x) => +x.ID), max: +es[0].MaxRanks, spell, name: d?.OverrideName_lang || null });
  }
  const tree = Object.fromEntries(nodes.map((n) => [n.ID, n.TraitTreeID]));
  for (const e of edges) { const t = tree[e.LeftTraitNodeID]; if (t && trees[t]) trees[t].edges.push([+e.LeftTraitNodeID, +e.RightTraitNodeID]); }
  const info = {}, list = [...spells];
  for (let i = 0; i < list.length && canSpend(80); i += 40) {
    const chunk = list.slice(i, i + 40);
    const d = await gql("{gameData{" + chunk.map((x) => `a${x}:ability(id:${x}){name icon}`).join(" ") + "}}");
    for (const x of chunk) info[x] = d.gameData[`a${x}`];
  }
  if (Object.keys(info).length < list.length) return null;
  for (const t of Object.values(trees)) for (const n of t.nodes) { n.name ??= info[n.spell]?.name ?? null; n.icon = info[n.spell]?.icon ?? null; }
  return { build: ver, at: Date.now(), trees };
}

async function main() {
  const state = load(STATE, {});
  for (const k of ["top", "deadly", "trash", "icons"]) state[k] ??= {};
  delete state.zones;
  const out = { updated: Math.floor(Date.now() / 1000), guild: null, raids: {}, errors, budget: null };
  if (!id || !secret) { note("keys", "WCL_CLIENT_ID or WCL_CLIENT_SECRET is empty in the workflow"); return { out, state }; }
  try { TOKEN = await token(); } catch (e) { if (String(e.message).startsWith("429")) { console.log("rate limited, skipping run"); process.exit(0); } throw e; }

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
  state.sample ??= {};
  state.kills ??= {};
  state.guild ??= {};
  const ctx = {};
  for (const [key, z] of Object.entries(zones)) ctx[key] = { key, z, encIds: new Set(z.encounters.map((e) => e.id)) };
  const encs = Object.values(ctx).flatMap((c) => c.z.encounters.map((e) => ({ ...c, enc: e.id })));
  const stale = (m, e, age) => !m[e] || now - (m[e].at ?? 0) > age;
  const oldest = (m) => (a, b) => (m[a.enc]?.at ?? 0) - (m[b.enc]?.at ?? 0);

  for (const c of Object.values(ctx)) {
    const sm = (state.sample[c.z.id] ??= {});
    const wk = now - 7 * DAY;
    for (let page = 1; page <= 2 && canSpend(40); page++) {
      try {
        const r = (await gql(REPORTS({ args: "", use: "", vars: {} }), { z: c.z.id, p: page, s: wk, e: now })).reportData.reports;
        for (const rep of r.data) sm[rep.code] = { t: rep.startTime, f: (rep.fights ?? []).filter((f) => c.encIds.has(f.encounterID)).map((f) => [f.encounterID, f.kill ? 1 : 0, f.id, rep.startTime + f.startTime, Math.round((f.endTime - f.startTime) / 1000)]) };
        if (page === 1) (state.sampleAt ??= {})[c.z.id] = now;
        if (!r.has_more_pages) break;
      } catch (e) { note(`sample ${c.key}`, e); break; }
    }
    const keep = Object.entries(sm).filter(([, v]) => v.t >= wk).sort((a, b) => b[1].t - a[1].t).slice(0, 400);
    state.sample[c.z.id] = Object.fromEntries(keep);
  }

  if (guild && (now - (state.guild.at ?? 0) > 50 * 60e3) && canSpend(60)) {
    const allEnc = new Set(Object.values(ctx).flatMap((c) => [...c.encIds]));
    const gs = { pulls: {}, codes: [] };
    let done = false;
    try {
      for (let page = 1; page < 20; page++) {
        if (!canSpend(20)) break;
        const r = (await gql(`query($g:Int,$p:Int,$s:Float,$e:Float){reportData{reports(guildID:$g,page:$p,limit:25,startTime:$s,endTime:$e){has_more_pages data{code startTime fights(killType:Encounters){id encounterID kill fightPercentage startTime endTime}}}}}`,
          { g: guild.id, p: page, s: SINCE, e: now })).reportData.reports;
        r.data.forEach((rep) => record(gs, rep, allEnc));
        if (!r.has_more_pages || !r.data.length) { done = true; break; }
      }
      if (done) state.guild = { at: now, enc: summarize(gs.pulls, allEnc), reports: gs.codes.length };
    } catch (e) { note("guild logs", e); }
  }

  for (const c of encs.filter((c) => stale(state.kills, c.enc, 6 * 3600e3)).sort(oldest(state.kills))) {
    if (!canSpend(budget.limit * 0.6)) break;
    try { const k = await rankedKills(c.enc); if (k) state.kills[c.enc] = k; } catch (e) { note(`kills ${c.enc}`, e); if (/database points|^429/.test(String(e.message))) break; }
  }

  const wipeRefs = (zid, enc) => Object.entries(state.sample[zid] ?? {}).flatMap(([code, v]) => v.f.filter((f) => f[0] === enc && !f[1]).map((f) => [code, f[2], f[3]])).sort((a, b) => b[2] - a[2]);

  for (const c of encs.filter((c) => stale(state.top, c.enc, state.top[c.enc]?.fights && !isPre(state.top[c.enc]) ? DAY : 3 * 3600e3)).sort(oldest(state.top))) {
    if (!canSpend(budget.limit * 0.3)) break;
    const prev = state.top[c.enc];
    try {
      if (prev?.from?.length && prev.comp && !isPre(prev)) { const r = await retable(prev); if (r) state.top[c.enc] = { ...r, pre: false }; }
      else {
        state.top[c.enc] = (await topKills(c.enc)) ?? { at: now, fights: 0 };
        if (!isPre(state.top[c.enc])) { delete state.typ?.[c.enc]; delete state.logtl?.[c.enc]; delete state.trash?.[c.enc]; }
      }
    } catch (e) { note(`top ${c.enc}`, e); if (/database points|^429/.test(String(e.message))) break; }
  }
  state.typ ??= {};
  for (const c of encs.filter((c) => state.top[c.enc]?.from?.length && (stale(state.typ, c.enc, 3 * DAY) || (FORMS[c.enc] && !state.typ[c.enc]?.phases?.some((p) => p.forms) && now - (state.typ[c.enc]?.at ?? 0) > 3600e3))).sort(oldest(state.typ))) {
    if (!canSpend(200)) break;
    try { const t = await typicalTimeline(c.enc, state.top[c.enc].from); state.typ[c.enc] = t ? { ...t, pre: isPre(state.top[c.enc]) } : { at: now }; } catch (e) { note(`typical ${c.enc}`, e); }
  }
  state.logtl ??= {};
  for (const c of encs.filter((c) => state.top[c.enc]?.from?.length && stale(state.logtl, c.enc, 3 * DAY)).sort(oldest(state.logtl))) {
    if (!canSpend(budget.limit * 0.3)) break;
    const kills = Object.entries(state.sample[c.z.id] ?? {}).flatMap(([code, v]) => v.f.filter((f) => f[0] === c.enc && f[1]).map((f) => [code, f[2]]));
    try { const t = await logTimeline(c.enc, state.top[c.enc].from, state.top[c.enc].dmg, kills); state.logtl[c.enc] = t ? { ...t, pre: isPre(state.top[c.enc]) } : { at: now }; } catch (e) { note(`timeline ${c.enc}`, e); }
  }
  state.raidTrash ??= {};
  state.trashRep ??= {};
  for (const c of Object.values(ctx)) {
    let tr = state.trashRep[c.key];
    if (!tr || now - tr.at > 3 * DAY) {
      const sm = state.sample[c.z.id] ?? {};
      const full = Object.entries(sm).map(([code, v]) => [code, new Set(v.f.filter((f) => f[1]).map((f) => f[0])).size]).filter(([, k]) => k >= 2).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([code]) => code);
      if (!full.length) continue;
      tr = state.trashRep[c.key] = { at: now, codes: full, reps: {} };
    }
    if (tr.v !== 2) { tr.v = 2; tr.reps = {}; }
    for (const code of tr.codes.filter((x) => !tr.reps[x]).slice(0, 4)) {
      if (!canSpend(budget.limit * 0.15)) break;
      try { tr.reps[code] = await trashReport(c, code); } catch (e) { if (!quiet(e)) note(`raid trash ${c.key}`, e); tr.reps[code] = { mobs: {}, ab: {}, packs: 0 }; }
    }
    const merged = mergeTrash(tr.reps);
    if (merged.reports) state.raidTrash[c.key] = { at: now, ...merged };
  }
  for (const c of encs.filter((c) => state.top[c.enc]?.from?.length && stale(state.trash, c.enc, 7 * DAY)).sort(oldest(state.trash))) {
    if (!canSpend(budget.limit * 0.25)) break;
    try { const t = await trash(c.enc, state.top[c.enc].from, c.encIds); if (t) state.trash[c.enc] = t; } catch (e) { note(`trash ${c.enc}`, e); }
  }
  for (const c of encs.filter((c) => wipeRefs(c.z.id, c.enc).length && stale(state.deadly, c.enc, DAY)).sort(oldest(state.deadly))) {
    if (!canSpend(budget.limit * 0.2)) break;
    try { const d = await deadly(c.enc, wipeRefs(c.z.id, c.enc), SIZE[c.key]); if (d) state.deadly[c.enc] = d; } catch (e) { note(`deaths ${c.enc}`, e); }
  }

  if (now - (state.talents?.at ?? 0) > DAY && canSpend(100)) {
    try {
      const t = await talentData(state.talents);
      if (t || state.talents?.build) state.talents = { at: now, build: t?.build ?? state.talents.build };
      if (t) fs.writeFileSync(`${DIR}/talents.json`, JSON.stringify(t));
    } catch (e) { note("talents", e); }
  }
  state.an ??= {};
  out.an = {};
  if (guild) {
    for (const [e, v] of Object.entries(state.an)) if (v.v !== 2) delete state.an[e];
    const anEncs = encs.filter((c) => state.top[c.enc]?.fights);
    // how far each boss really got, from what's on disk
    const level = (enc) => {
      const idx = load(`${DIR}/an/${enc}.json`, null);
      if (idx?.v !== 2 || !Object.keys(idx.specs).length) return 0;
      for (const L of [...AN_STEPS].reverse()) if (Object.values(idx.specs).every((m) => m.top >= Math.min(L, m.ranked ?? L))) return L;
      return 0;
    };
    if (state.rankedV !== 2) {
      for (const c of anEncs) {
        const f = `${DIR}/an/${c.enc}.json`, idx = load(f, null);
        if (idx?.specs) { for (const m of Object.values(idx.specs)) m.ranked = null; fs.writeFileSync(f, JSON.stringify(idx)); }
      }
      state.rankedV = 2;
    }
    for (const c of anEncs) if (state.an[c.enc]) state.an[c.enc].n = level(c.enc);
    const reached = (c, n) => (state.an[c.enc]?.n ?? 0) >= n && (!state.an[c.enc].part || state.an[c.enc].n >= AN_STEPS[1]);
    // each boss moves on to top 20 as soon as it has its top 3, no waiting on the slowest boss
    const wantOf = (c) => ((state.an[c.enc]?.n ?? 0) >= AN_STEPS[0] ? AN_STEPS[1] : AN_STEPS[0]);
    const want = AN_STEPS[1];
    const filling = anEncs.some((c) => (state.an[c.enc]?.n ?? 0) < AN_STEPS[1]);
    // while bosses are still filling, the daily refresh of finished ones waits
    const due = (c) => { const a = state.an[c.enc]; return !a || a.part || a.gv !== 3 || (a.n ?? 0) < wantOf(c) || (!filling && Date.now() - a.at > DAY); };
    const kcache = {};
    let classes = null, spent = 0;
    const rk = (c) => [state.an[c.enc]?.part ? 0 : 1, state.an[c.enc]?.n ?? 0, state.an[c.enc]?.at ?? 0, ["hyjal", "ony", "bd"].indexOf(c.key), c.z.encounters.findIndex((e) => e.id === c.enc)];
    const cmp = (x, y) => { const a = rk(x), b = rk(y); for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i]; return 0; };
    // new guild kills first: cheap, and they shouldn't wait on the daily top refresh
    const reread = anEncs.some((c) => state.an[c.enc] && state.an[c.enc].gv !== 3);
    if (state.guild.at && (state.anGuildSeen !== state.guild.at || reread)) {
      let ok = true;
      const pend = [];
      try {
        const nb = (c) => Object.keys(state.an[c.enc]?.best ?? {}).length;
        for (const c of [...anEncs].sort((x, y) => nb(x) - nb(y) || (y.key === "ony") - (x.key === "ony"))) {
          const a = state.an[c.enc];
          if (!a || (a.gv !== 2 && a.gv !== 3)) continue;
          const kills = await guildKills(guild.id, c.z.id, kcache);
          if (a.gv === 3 && !kills.some((k) => k[0] === c.enc && !(a.seen ?? []).includes(`${k[1]}:${k[2]}`))) continue;
          pend.push(c.enc);
          if (!ok || !canSpend(AN_KEEP + 20)) { ok = false; continue; }
          classes ??= (await gql("{gameData{classes{name specs{name slug}}}}")).gameData.classes;
          const before = budget.left, t0 = Date.now();
          await analyze(c, guild.id, a, want, classes, kcache, true);
          if ((a.gAt ?? 0) < t0) ok = false; else pend.pop();
          spent += before - budget.left;
        }
      } catch (e) { ok = false; note("analyze guild pass", e); }
      state.anGuildPending = pend;
      if (ok) state.anGuildSeen = state.guild.at;
    }
    // procs for Sonder's players go ahead of the fill, everyone else's after it
    const procPass = async (m, flag) => {
      for (const c of anEncs) {
        const a = state.an[c.enc];
        if (!a || a.gv !== 3 || a[flag] === 1 || !canSpend(AN_KEEP + 20)) continue;
        const before = budget.left;
        try {
          classes ??= (await gql("{gameData{classes{name specs{name slug}}}}")).gameData.classes;
          await analyze(c, guild.id, a, wantOf(c), classes, kcache, m);
        } catch (e) { note(`procs ${c.enc}`, e); }
        spent += before - budget.left;
      }
    };
    await procPass("procs-guild", "pg");
    await procPass("procs", "pv");
    // the top-20 fill waits until every boss has re-read Sonder's kills
    const rereadLeft = anEncs.some((c) => state.an[c.enc] && state.an[c.enc].gv !== 3);
    for (const c of rereadLeft ? [] : anEncs.filter(due).sort(cmp)) {
      if (!canSpend(AN_KEEP + 20)) break;
      const before = budget.left;
      try {
        classes ??= (await gql("{gameData{classes{name specs{name slug}}}}")).gameData.classes;
        const a = (state.an[c.enc] ??= { v: 2 });
        const r = await analyze(c, guild.id, a, wantOf(c), classes, kcache);
        a.at = Date.now(); a.part = r.cut; a.n = level(c.enc);
        a.cost = Math.round((a.cost ?? 0) + before - budget.left);
        spent += before - budget.left;
      } catch (e) { note(`analyze ${c.enc}`, e); }
    }
    // how far along the procs are, for the sync bar
    {
      const fights = new Set(), left = new Set();
      for (const c of anEncs) for (const f of fs.existsSync(`${DIR}/an/${c.enc}`) ? fs.readdirSync(`${DIR}/an/${c.enc}`) : []) {
        const d = load(`${DIR}/an/${c.enc}/${f}`, {});
        for (const p of [...(d.top ?? []), ...(d.guild ?? [])]) { if (p.src == null) continue; const k = `${p.code}:${p.fight}`; fights.add(k); if (!p.procs) left.add(k); }
      }
      if (PROC_COST.length) state.procCost = Math.round((PROC_COST.reduce((a, b) => a + b, 0) / PROC_COST.length) * 10) / 10;
      if (PROC_COST.length) state.procAt = Date.now();
      const rate = Math.max(150, (state.anSpend ?? []).reduce((x, [, p]) => x + p, 0) / Math.max(1, (Date.now() - (state.anSpend?.[0]?.[0] ?? Date.now())) / 3600e3) || 350);
      state.procs = { done: fights.size - left.size, total: fights.size, eta: left.size ? Date.now() + Math.round(left.size * (state.procCost ?? 3) / rate * 3600e3) : null };
    }
    for (const f of fs.existsSync(`${DIR}/an`) ? fs.readdirSync(`${DIR}/an`) : []) { const e = f.replace(/\.json$/, ""); if (f.endsWith(".json")) out.an[e] = state.an[e]?.at ?? fs.statSync(`${DIR}/an/${f}`).mtimeMs; }
    out.anN = Object.fromEntries(Object.entries(state.an).map(([e, v]) => [e, v.n ?? 0]));
    out.anCost = Object.fromEntries(Object.entries(state.an).map(([e, v]) => [e, v.cost ?? null]));
    out.anWant = want;
    if (state.itemV !== 2) { state.itemMap = {}; state.itemMulti = {}; state.itemV = 2; }
    state.itemMap = { ...(state.itemMap ?? {}), ...itemMap };
    state.itemMulti = { ...(state.itemMulti ?? {}), ...itemMulti };
    state.itemInfo ??= {};
    const needItems = [...new Set(Object.values(state.itemMap))].filter((x) => !(x in state.itemInfo));
    for (let i = 0; i < needItems.length && canSpend(80); i += 40) {
      const chunk = needItems.slice(i, i + 40);
      try {
        const d = await gql("{gameData{" + chunk.map((x) => `i${x}:item(id:${x}){name icon}`).join(" ") + "}}");
        for (const x of chunk) state.itemInfo[x] = d.gameData[`i${x}`] ? [d.gameData[`i${x}`].name, d.gameData[`i${x}`].icon] : null;
      } catch (e) { note("items", e); break; }
    }
    const items = {};
    for (const [ab, it] of Object.entries(state.itemMap)) if (state.itemInfo[it]) items[ab] = [...state.itemInfo[it], +it, state.itemMulti[ab] ? 1 : 0];
    fs.writeFileSync(`${DIR}/items.json`, JSON.stringify(items));
    state.anSpend = [...(state.anSpend ?? []), [Date.now(), Math.round(spent)]].filter(([t]) => Date.now() - t < 6 * 3600e3);
    const hrs = Math.max(1, (Date.now() - state.anSpend[0][0]) / 3600e3);
    const rate = Math.max(150, state.anSpend.reduce((x, [, p]) => x + p, 0) / hrs || 350);
    const doneN = anEncs.filter((c) => reached(c, want)).length;
    const left = anEncs.reduce((x, c) => x + (reached(c, want) ? 0 : (reached(c, AN_STEPS[0]) ? 0 : 320) + 1500 * (state.an[c.enc]?.part ? 0.6 : 1)), 0);
    out.seed = { done: doneN, total: anEncs.length, want, eta: doneN < anEncs.length ? Date.now() + Math.round(left / rate * 3600e3) : null };
  }

  // who is actually in the guild: pugs in Sonder's raids show up in the guild parses, so look each name up once a week
  state.members ??= {};
  const gid = out.guild?.id;
  if (gid) {
    const names = new Set();
    for (const a of Object.values(state.an ?? {})) for (const b of Object.values(a.best ?? {})) names.add(b.name);
    const stale = [...names].filter((n) => !state.members[n] || now - state.members[n].at > 7 * DAY);
    for (let i = 0; i < stale.length && canSpend(40); i += 25) {
      const chunk = stale.slice(i, i + 25);
      try {
        const d = await gql("{characterData{" + chunk.map((n, j) => `c${j}:character(name:${JSON.stringify(n)},serverSlug:"${GUILD.server}",serverRegion:"${GUILD.region}"){guilds{id}}`).join(" ") + "}}");
        chunk.forEach((n, j) => { const c = d.characterData[`c${j}`]; state.members[n] = { g: !!c?.guilds?.some((x) => x.id === gid), at: now }; });
      } catch (e) { note("members", e); break; }
    }
    const inG = [], outG = [];
    for (const n of names) if (state.members[n]) (state.members[n].g ? inG : outG).push(n);
    fs.writeFileSync(`${DIR}/roster.json`, JSON.stringify({ at: now, in: inG.sort(), out: outG.sort() }));
  }

  const want = load("data/spell-ids.json", []).filter((x) => !(x in state.icons));
  for (let i = 0; i < want.length && canSpend(); i += 40) {
    const chunk = want.slice(i, i + 40);
    try {
      const d = await gql("{gameData{" + chunk.map((x) => `a${x}:ability(id:${x}){icon}`).join(" ") + "}}");
      for (const x of chunk) state.icons[x] = d.gameData[`a${x}`]?.icon ?? null;
    } catch (e) { note("icons", e); break; }
  }

  for (const [key, c] of Object.entries(ctx)) {
    const sm = Object.values(state.sample[c.z.id] ?? {});
    const week = Object.fromEntries([...c.encIds].map((e) => [e, { pulls: 0, kills: 0, wipes: 0, killTime: 0 }]));
    for (const rep of sm) for (const [enc, kill, , , dur] of rep.f) { const w = week[enc]; w.pulls++; if (kill) { w.kills++; w.killTime += dur || 0 } else w.wipes++; }
    for (const w of Object.values(week)) { w.avgKill = w.kills && w.killTime ? Math.round(w.killTime / w.kills) : null; delete w.killTime }
    out.raids[key] = {
      zoneID: c.z.id,
      zone: c.z.name,
      sample: { reports: sm.length, since: now - 7 * DAY },
      trash: state.raidTrash[key] ?? null,
      encounters: Object.fromEntries(c.z.encounters.map((e) => {
        const t = state.top[e.id];
        return [e.id, {
          name: e.name,
          kills: state.kills[e.id] ?? null,
          week: week[e.id],
          guild: state.guild.enc?.[e.id] ?? null,
          top: t?.fights ? { fights: t.fights, pre: isPre(t), at: t.at, comp: t.comp, fastest: t.fastest, dmg: t.dmg, schools: t.schools, tables: t.tables } : null,
          deadly: state.deadly[e.id]?.spells?.length ? state.deadly[e.id] : null,
          trash: state.trash[e.id]?.packs ? state.trash[e.id] : null,
          logtl: state.logtl[e.id]?.rows ? state.logtl[e.id] : null,
          typ: state.typ[e.id]?.phases ? { ...state.typ[e.id], phases: state.typ[e.id].phases.map((p) => ({ ...p, rows: p.rows.filter((r) => !state.raidTrash[key]?.mobs?.[r.src] && r.seen >= Math.ceil(state.typ[e.id].kills * 0.7)) })) } : null,
        }];
      })),
    };
  }
  out.icons = Object.fromEntries(Object.entries(state.icons).filter(([, v]) => v));
  out.budget = budget;
  out.range = { from: SINCE, to: Math.max(state.guild?.at ?? 0, ...Object.values(state.sampleAt ?? {})) || now };
  out.sync = syncStatus(state, encs, ctx, wipeRefs, out.seed, now);
  return { out, state };
}

// one entry per part of the sync, for the bars in the header
function syncStatus(state, encs, ctx, wipeRefs, seed, now) {
  const reset = now + (budget.resetIn ?? 3600) * 1000;
  const nextRun = () => { const d = new Date(now); const m = d.getUTCMinutes(); d.setUTCSeconds(0, 0); d.setUTCMinutes(m < 7 ? 7 : m < 37 ? 37 : 67); return d.getTime(); };
  const after = () => (budget.left < 300 ? Math.max(nextRun(), reset) : nextRun());
  const part = (map, list, age) => {
    const ats = list.map((c) => map?.[c.enc ?? c]?.at ?? 0);
    const done = ats.filter((t, i) => t && now - t < age(list[i])).length;
    return { done, total: list.length, at: Math.max(0, ...ats) || null, oldest: Math.min(...ats.filter(Boolean), Infinity) };
  };
  const row = (id, name, p, every, extra = {}) => {
    const full = p.done >= p.total;
    const st = full ? "ok" : p.at && now - p.at < 40 * 60e3 ? "run" : "queue";
    const next = full ? (p.oldest !== Infinity && p.oldest ? Math.max(nextRun(), p.oldest + every) : nextRun()) : after();
    return { id, name, done: p.done, total: p.total, at: p.at, state: st, next, every, ...extra };
  };
  const top = encs.filter((c) => state.top[c.enc]?.from?.length);
  const zones = Object.values(ctx).map((c) => c.z.id);
  const boss = ["top", "typ", "logtl", "trash"].map((k) => part(state[k], k === "top" ? encs : top, (c) => k === "top" ? (state.top[c.enc]?.fights && !isPre(state.top[c.enc]) ? DAY : 3 * 3600e3) : k === "trash" ? 7 * DAY : 3 * DAY));
  const dl = encs.filter((c) => wipeRefs(c.z.id, c.enc).length);
  boss.push(part(state.deadly, dl, () => DAY));
  const sum = boss.reduce((a, b) => ({ done: a.done + b.done, total: a.total + b.total, at: Math.max(a.at ?? 0, b.at ?? 0) || null, oldest: Math.min(a.oldest, b.oldest) }), { done: 0, total: 0, at: null, oldest: Infinity });
  const anEncs = encs.filter((c) => state.top[c.enc]?.fights);
  const pend = state.anGuildSeen === state.guild?.at ? [] : (state.anGuildPending ?? []);
  const gAts = anEncs.map((c) => state.an?.[c.enc]?.gAt ?? 0);
  const out = [
    row("guild", "Sonder logs", { done: state.guild?.at && now - state.guild.at < 90 * 60e3 ? 1 : 0, total: 1, at: state.guild?.at ?? null, oldest: state.guild?.at ?? Infinity }, 50 * 60e3, { note: `${state.guild?.reports ?? 0} reports, kills and wipes per boss` }),
    row("kills", "Kill counts", part(state.kills, encs, () => 6 * 3600e3), 6 * 3600e3, { note: "total kills logged per boss" }),
    row("week", "Wipe rates", part(Object.fromEntries(Object.entries(state.sampleAt ?? {}).map(([k, v]) => [k, { at: v }])), zones, () => 90 * 60e3), 30 * 60e3, { note: "pulls logged in the last 7 days" }),
    row("boss", "Boss details", sum, DAY, { note: "top kill, ability timeline, trash, deadliest abilities" }),
    row("antop", "Analyze: top parses", { done: seed?.done ?? 0, total: seed?.total ?? anEncs.length, at: Math.max(0, ...anEncs.map((c) => state.an?.[c.enc]?.at ?? 0)) || null, oldest: Math.min(...anEncs.map((c) => state.an?.[c.enc]?.at ?? Infinity)) }, DAY, { note: seed ? `top ${seed.want} per spec` : "", eta: seed?.eta ?? null }),
    row("anguild", "Analyze: Sonder parses", { done: anEncs.length - pend.length, total: anEncs.length, at: Math.max(0, ...gAts) || null, oldest: Math.min(...gAts.filter(Boolean), Infinity) }, 50 * 60e3, { note: pend.length ? `${pend.length} bosses have new guild kills to read` : "best parse per player and spec" }),
    row("procs", "Analyze: procs", { done: state.procs?.done ?? 0, total: state.procs?.total || 1, at: state.procAt ?? null, oldest: state.procAt ?? Infinity }, DAY, { note: "procs on every parse, Sonder first", eta: state.procs?.eta ?? null }),
    row("talents", "Talents and items", { done: state.talents?.at && now - state.talents.at < DAY + 3600e3 ? 1 : 0, total: 1, at: state.talents?.at ?? null, oldest: state.talents?.at ?? Infinity }, DAY, { note: "talent trees, trinket and item names" }),
  ];
  return out;
}

const { out, state } = await main();
fs.mkdirSync(DIR, { recursive: true });
fs.writeFileSync(STATE, JSON.stringify(state));
fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
