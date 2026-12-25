const HOST = "forever.warcraftlogs.com";
const id = process.env.WCL_CLIENT_ID, secret = process.env.WCL_CLIENT_SECRET;
const tok = (await (await fetch(`https://${HOST}/oauth/token`, { method: "POST", headers: { Authorization: "Basic " + Buffer.from(`${id}:${secret}`).toString("base64"), "Content-Type": "application/x-www-form-urlencoded" }, body: "grant_type=client_credentials" })).json()).access_token;
let last = null;
async function q(label, query, variables = {}) {
  const r = await fetch(`https://${HOST}/api/v2/client`, { method: "POST", headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json" }, body: JSON.stringify({ query: query.replace("{", "{rateLimitData{limitPerHour pointsSpentThisHour} "), variables }) });
  const j = await r.json();
  const spent = j.data?.rateLimitData?.pointsSpentThisHour;
  console.log(`## ${label} cost=${last == null ? "?" : (spent - last).toFixed(2)} spent=${spent}`);
  last = spent;
  if (j.errors) console.log("ERR", JSON.stringify(j.errors).slice(0, 500));
  return j.data;
}
const show = (x, n = 1500) => console.log(JSON.stringify(x).slice(0, n));
await q("start", "{gameData{zone(id:3002){name}}}");
const cls = await q("classes", "{gameData{classes{id name slug specs{id name slug}}}}");
show(cls.gameData.classes, 2500);
const rk = await q("rankings mage fire", "{worldData{encounter(id:3337){name characterRankings(className:\"Mage\",specName:\"Fire\",metric:dps)}}}");
const R = rk.worldData.encounter.characterRankings;
console.log("rank keys", Object.keys(R), "n", R.rankings?.length);
show(R.rankings?.slice(0, 2), 3000);
const g = await q("guild reports", "{reportData{reports(guildID:834738,zoneID:3002,limit:10){data{code startTime fights(killType:Kills){id encounterID startTime endTime}}}}}");
const reps = g.reportData.reports.data;
let code, fid;
for (const r of reps) { const f = r.fights.find((f) => f.encounterID === 3337); if (f) { code = r.code; fid = f.id; break; } }
console.log("guild bandalar", code, fid, "reports", reps.length);
const pd = await q("playerDetails", "query($c:String,$f:[Int]){reportData{report(code:$c){playerDetails(fightIDs:$f) masterData{actors(type:\"Player\"){id name subType server}}}}}", { c: code, f: [fid] });
show(pd.reportData.report.playerDetails, 2500);
show(pd.reportData.report.masterData.actors.slice(0, 3));
const ci = await q("combatantinfo", "query($c:String,$f:[Int]){reportData{report(code:$c){events(fightIDs:$f,dataType:CombatantInfo,limit:100){data nextPageTimestamp}}}}", { c: code, f: [fid] });
const ev = ci.reportData.report.events.data;
console.log("ci n", ev.length);
for (const e of ev.slice(0, 3)) show({ src: e.sourceID, specID: e.specID, talents: e.talents, talentTree: e.talentTree, custom: e.customPowerSet }, 2500);
const ca = await q("casts friendlies", "query($c:String,$f:[Int]){reportData{report(code:$c){events(fightIDs:$f,dataType:Casts,hostilityType:Friendlies,limit:10000){data nextPageTimestamp}}}}", { c: code, f: [fid] });
const ce = ca.reportData.report.events;
console.log("casts n", ce.data.length, "next", ce.nextPageTimestamp, "types", [...new Set(ce.data.map((e) => e.type))]);
show(ce.data.slice(0, 4));
const top = R.rankings?.[0];
if (top) {
  const a = await q("top actors", "query($c:String){reportData{report(code:$c){masterData{actors(type:\"Player\"){id name}}}}}", { c: top.report.code });
  const me = a.reportData.report.masterData.actors.find((x) => x.name === top.name);
  const tc = await q("top casts one player", "query($c:String,$f:[Int],$s:Int){reportData{report(code:$c){events(fightIDs:$f,dataType:Casts,sourceID:$s,limit:10000){data nextPageTimestamp}}}}", { c: top.report.code, f: [top.report.fightID], s: me?.id });
  console.log("top casts n", tc.reportData.report.events.data.length);
  const tci = await q("top combatantinfo", "query($c:String,$f:[Int]){reportData{report(code:$c){events(fightIDs:$f,dataType:CombatantInfo,limit:100){data}}}}", { c: top.report.code, f: [top.report.fightID] });
  const mine = tci.reportData.report.events.data.find((e) => e.sourceID === me?.id);
  show(mine && { talents: mine.talents, talentTree: mine.talentTree, keys: Object.keys(mine) }, 3000);
}
const ab = await q("abilities", "query($c:String){reportData{report(code:$c){masterData{abilities{gameID name icon type}}}}}", { c: code });
console.log("abilities", ab.reportData.report.masterData.abilities.length);
