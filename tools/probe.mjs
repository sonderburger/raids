const get = async (u) => { const r = await fetch(u, { headers: { "User-Agent": "Mozilla/5.0" } }); return [r.status, await r.text()]; };
const [, t] = await get("https://wago.tools/api/builds");
const wf = JSON.parse(t).wowf;
console.log("wowf", JSON.stringify(wf.slice(0, 3).map((b) => [b.version, b.created_at])));
const ver = wf[0].version;
for (const tbl of ["TraitNodeEntry", "TraitNode", "TraitDefinition", "TraitTree", "TraitNodeXTraitNodeEntry", "TraitEdge", "TraitSubTree", "TraitTreeLoadout", "SpecSetMember", "ChrSpecialization", "TraitCurrency", "TraitCond", "TraitNodeXTraitCond", "TraitNodeGroup", "TraitNodeGroupXTraitNode"]) {
  const [s, c] = await get(`https://wago.tools/db2/${tbl}/csv?build=${ver}`);
  const lines = c.split("\n");
  console.log(`== ${tbl} ${s} rows=${lines.length}`);
  console.log(lines.slice(0, 3).join(" | ").slice(0, 400));
  if (tbl === "TraitNodeEntry") console.log("has 130680:", lines.find((l) => l.startsWith("130680,")));
  if (tbl === "TraitNode") console.log("has 105950:", lines.find((l) => l.startsWith("105950,")));
}
