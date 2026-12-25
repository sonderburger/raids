const get = async (u) => { const r = await fetch(u, { headers: { "User-Agent": "Mozilla/5.0" } }); const t = await r.text(); return [r.status, t]; };
const [s, t] = await get("https://wago.tools/api/builds");
console.log("builds", s, t.length);
try { const j = JSON.parse(t); console.log("products", Object.keys(j)); for (const k of Object.keys(j)) if (/forever|classic|era|vanilla/i.test(k)) console.log(k, JSON.stringify(j[k].slice(0, 3))); } catch (e) { console.log(t.slice(0, 500)); }
for (const tbl of ["TraitNodeEntry", "TraitNode", "TraitDefinition", "TraitTree", "TraitNodeXTraitNodeEntry", "TraitCond", "TraitNodeGroup", "TraitNodeGroupXTraitNode", "TraitEdge", "TalentTab"]) {
  const [s2, t2] = await get(`https://wago.tools/db2/${tbl}/csv?product=wow_forever`);
  console.log(tbl, s2, t2.length, JSON.stringify(t2.slice(0, 300)));
}
const [s3, t3] = await get("https://wago.tools/db2/TraitNodeEntry/csv");
console.log("default product", s3, JSON.stringify(t3.slice(0, 200)));
