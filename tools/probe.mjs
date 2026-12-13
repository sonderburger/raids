import fs from "node:fs";
const HOST = "forever.warcraftlogs.com";
const id = process.env.WCL_CLIENT_ID, secret = process.env.WCL_CLIENT_SECRET;
const tok = (await (await fetch(`https://${HOST}/oauth/token`, { method: "POST", headers: { Authorization: "Basic " + Buffer.from(`${id}:${secret}`).toString("base64"), "Content-Type": "application/x-www-form-urlencoded" }, body: "grant_type=client_credentials" })).json()).access_token;
const gql = async (query, variables = {}) => (await (await fetch(`https://${HOST}/api/v2/client`, { method: "POST", headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json" }, body: JSON.stringify({ query, variables }) })).json());
const parse = (v) => (typeof v === "string" ? JSON.parse(v) : v);
const shape = (v, d = 0) => Array.isArray(v) ? (v.length ? [shape(v[0], d + 1), `len ${v.length}`] : []) : v && typeof v === "object" ? (d > 3 ? "{...}" : Object.fromEntries(Object.entries(v).slice(0, 40).map(([k, x]) => [k, shape(x, d + 1)]))) : v;
const out = {};
const ex = await gql("{worldData{encounter(id:3337){fightRankings(metric:execution)}}}");
const fr = parse(ex.data?.worldData?.encounter?.fightRankings);
out.exec = shape(fr) ?? ex.errors;
const sp = await gql("{worldData{encounter(id:3337){fightRankings(metric:speed)}}}");
const fs2 = parse(sp.data?.worldData?.encounter?.fightRankings);
out.speedTop = { count: fs2?.count, keys: Object.keys(fs2 ?? {}), first: fs2?.rankings?.[0] };
const r0 = fr?.rankings?.[0];
out.r0 = r0;
const code = r0?.report?.code, fight = r0?.report?.fightID;
const rep = await gql(`query($c:String,$f:[Int]){reportData{report(code:$c){
 fights{id encounterID kill name startTime endTime enemyNPCs{gameID id instanceCount groupCount}}
 masterData{actors(type:"NPC"){gameID id name}}
 d:table(dataType:Deaths,fightIDs:$f) a:table(dataType:DamageTaken,viewBy:Ability,fightIDs:$f) p:playerDetails(fightIDs:$f)}}
 rateLimitData{limitPerHour pointsSpentThisHour pointsResetIn}}`, { c: code, f: [fight] });
const R = rep.data?.reportData?.report;
out.repErr = rep.errors;
out.rate = rep.data?.rateLimitData;
out.fights = R?.fights?.slice(0, 60).map((f) => ({ id: f.id, enc: f.encounterID, kill: f.kill, name: f.name, s: f.startTime, e: f.endTime, npcs: f.enemyNPCs?.length }));
out.fightSample = R?.fights?.find((f) => !f.encounterID);
out.actors = R?.masterData?.actors?.slice(0, 20);
out.deaths = shape(parse(R?.d));
out.deathFirst = parse(R?.d)?.data?.entries?.[0];
out.dmgFirst = parse(R?.a)?.data?.entries?.[0];
out.dmgShape = shape(parse(R?.a));
const rl = await gql("{reportData{reports(zoneID:3002,limit:3,page:1){has_more_pages total data{code startTime}}}}");
out.reportsOrder = rl.data ?? rl.errors;
const ab = await gql("{gameData{ability(id:1250387){id name icon}}}");
out.ability = ab.data ?? ab.errors;
fs.mkdirSync("data", { recursive: true });
fs.writeFileSync("data/probe.json", JSON.stringify(out, null, 1));
