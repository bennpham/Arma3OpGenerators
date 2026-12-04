#!/usr/bin/env node
/*
 * smoke-test.mjs — headless verification of the generator core.
 *
 * op-generator.html keeps its generator core pure and `module.exports`-able so it
 * can be driven from Node. Node cannot `require` an HTML file, so this harness
 * slices the <script> block out and evaluates it with `document` undefined — the
 * UI IIFE is guarded by `typeof document !== "undefined"` and self-skips.
 *
 * Covers: a golden regression against the pre-multi-map default output, roster and
 * emitter coverage across every shipped faction, mission.sqm structural integrity,
 * and world/anchor sanity.
 *
 * Usage: node tools/smoke-test.mjs [--verbose]
 *        exits non-zero on the first failing assertion group.
 */

import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const VERBOSE = process.argv.includes("--verbose");

/* ---- load the core ---- */

export function loadCore(file = join(ROOT, "op-generator.html")) {
  const html = readFileSync(file, "utf8");
  const open = html.indexOf("<script>");
  const close = html.lastIndexOf("</script>");
  if (open < 0 || close < 0) throw new Error(`${file}: no <script> block found`);

  const mod = { exports: {} };
  vm.runInNewContext(html.slice(open + 8, close), {
    module: mod, console, Math, Object, Array, String, Number, JSON, isNaN,
  });
  if (!mod.exports.buildSQM) throw new Error("core did not export buildSQM");
  return mod.exports;
}

/* ---- assertions ---- */

let checks = 0;
const failures = [];

function ok(cond, msg) {
  checks++;
  if (!cond) failures.push(msg);
  else if (VERBOSE) console.log(`  ok  ${msg}`);
}
function eq(actual, expected, msg) {
  ok(actual === expected, `${msg} — expected ${expected}, got ${actual}`);
}
function group(name, fn) {
  console.log(name);
  const before = failures.length;
  fn();
  const added = failures.length - before;
  if (added) console.log(`  ${added} FAILED`);
}

/* ---- mission.sqm structural checks ---- */

/** Every `items=N;` must match the count of sibling `class ItemK` blocks that follow it. */
function checkItemCounts(sqm, label) {
  const lines = sqm.split("\r\n");
  const stack = [];       // { depth, expected, seen }
  let depth = 0;

  for (const line of lines) {
    const indent = line.match(/^\t*/)[0].length;
    const s = line.trim();

    if (s === "{") { depth++; continue; }
    if (s === "};" || s === "}") {
      depth--;
      while (stack.length && stack[stack.length - 1].depth > depth) {
        const f = stack.pop();
        ok(f.seen === f.expected,
          `${label}: items=${f.expected} but ${f.seen} class Item* siblings`);
      }
      continue;
    }
    const items = s.match(/^items=(\d+);$/);
    if (items) { stack.push({ depth, expected: +items[1], seen: 0 }); continue; }
    const item = s.match(/^class Item\d+$/);
    if (item && stack.length && stack[stack.length - 1].depth === indent) {
      stack[stack.length - 1].seen++;
    }
  }
  while (stack.length) {
    const f = stack.pop();
    ok(f.seen === f.expected, `${label}: items=${f.expected} but ${f.seen} siblings`);
  }
}

function checkStructure(sqm, label) {
  const braces = (sqm.match(/\{/g) || []).length - (sqm.match(/\}/g) || []).length;
  eq(braces, 0, `${label}: brace balance`);
  ok(!/__NEXTID__|__ITEM__|__ADDONS__|__METADATA__/.test(sqm),
    `${label}: no unsubstituted placeholders`);
  ok(!/undefined|\[object Object\]|NaN/.test(sqm),
    `${label}: no undefined/NaN leaked into output`);

  const ids = [...sqm.matchAll(/^\t*id=(\d+);$/gm)].map((m) => +m[1]).sort((a, b) => a - b);
  ok(ids.length > 0, `${label}: emits at least one id`);
  const dupes = ids.filter((v, i) => i && v === ids[i - 1]);
  eq(dupes.length, 0, `${label}: entity ids are unique`);

  const next = sqm.match(/nextID=(\d+);/);
  ok(next && +next[1] === ids[ids.length - 1] + 1,
    `${label}: ItemIDProvider.nextID = max(id)+1`);

  /*
   * No entity may carry an init field: they re-run for every JIP player. Anything that
   * needs to fire once belongs in a waypoint's On Activation, which does not.
   */
  ok(!/\binit=/.test(sqm), `${label}: no init fields emitted`);

  /* The garrison's waypoint contract does not apply to the reinforcement layer, which
   * carries its own hold / move / seek-and-destroy / cycle chain — checked separately. */
  checkWaypoints(withoutLayer(sqm, / - Reinforcements$/), label);
  checkItemCounts(sqm, label);
}

/** Line range of the Layer block whose name matches `re`, or null. */
function findLayer(sqm, re) {
  const lines = sqm.split("\r\n");
  for (let i = 1; i < lines.length; i++) {
    const m = lines[i].match(/^\t*name="(.*)";$/);
    if (!m || !re.test(m[1]) || !/dataType="Layer";$/.test(lines[i - 1])) continue;
    const head = i - 3;                               // class ItemN, {, dataType, name
    const indent = lines[head].match(/^\t*/)[0];
    for (let j = head + 1; j < lines.length; j++) {
      if (lines[j] === indent + "};") return { lines, start: head, end: j };
    }
  }
  return null;
}

function withoutLayer(sqm, re) {
  const f = findLayer(sqm, re);
  if (!f) return sqm;
  return [...f.lines.slice(0, f.start), ...f.lines.slice(f.end + 1)].join("\r\n");
}

/** The layer's body, without its `class ItemN` line, which shifts with sibling order. */
function layerText(sqm, re) {
  const f = findLayer(sqm, re);
  return f ? f.lines.slice(f.start + 1, f.end + 1).join("\r\n") : null;
}

/*
 * Every waypoint is a MOVE carrying exactly one FHQ task call, and each group has exactly
 * one of them. The old Cycle-closed patrol ring must be gone.
 */
const FHQ_TASK =
  /^\[group this, (\d+\] call FHQ_fnc_taskPatrol|getPos this, 30, 50, 1\] call FHQ_fnc_taskDefend);$/;

function checkWaypoints(sqm, label) {
  /* Line-scanned rather than block-matched: the emitter writes CRLF, which makes a
   * `[\s\S]*?` block regex quietly match nothing. */
  const lines = sqm.split(/\r?\n/);
  let wps = 0, groups = 0, bad = [];

  for (let i = 0; i < lines.length; i++) {
    if (/^\t*dataType="Group";$/.test(lines[i])) groups++;
    if (!/^\t*dataType="Waypoint";$/.test(lines[i])) continue;
    wps++;
    const body = [];
    for (let j = i + 1; j < lines.length && !/^\t*dataType=/.test(lines[j]); j++) {
      body.push(lines[j].trim());
      if (lines[j] === lines[i].replace(/dataType.*/, "").slice(0, -1) + "};") break;
    }
    const joined = body.join("\n");
    if (!/^type="Move";$/m.test(joined)) bad.push("not a MOVE");
    const exp = joined.match(/^expActiv="([^"]*)";$/m);
    if (!exp) bad.push("no expActiv");
    else if (!FHQ_TASK.test(exp[1])) bad.push(`bad expActiv: ${exp[1]}`);
  }

  ok(wps > 0, `${label}: emits at least one waypoint`);
  ok(!/type="Cycle"/.test(sqm), `${label}: no Cycle waypoints remain`);
  eq(bad.length, 0, `${label}: every waypoint is a MOVE with an FHQ task preset${bad.length ? ` — ${bad[0]}` : ""}`);
  eq(wps, groups - 1, `${label}: one waypoint per enemy group, none for the players`);
}


/* ---- the runs ---- */

const G = loadCore();

const DEFAULT_CFG = {
  seed: 482913, x: 16780.6, y: 12604.5, anchor: "Pyrgos",
  opKey: "checkpoint", factionKey: "EAST|OPF_F", playerFactionKey: "WEST|BLU_F",
  strength: 1, skill: 0.55, patrolRadius: 250,
  insDist: 900, insBrg: 225, squad: 4, objectives: 3,
  waypoints: true, zeus: true, fhq: true,
  missionName: "", author: "Phantom Six", hour: 12, weather: "fair",
};

/* The addons[] and AddonsMetaData blocks are derived from emitted classnames now,
 * so they are expected to differ from the pre-change output. Everything else must not. */
const stripDerived = (s) => s
  .replace(/addons\[\]=\r\n\{\r\n[\s\S]*?\r\n\};\r\n/, "")
  .replace(/class AddonsMetaData\r\n\{\r\n[\s\S]*?\r\n\};\r\n/, "");

const sha = (s) => createHash("sha256").update(s).digest("hex");

/*
 * Captured from the pre-multi-map generator at commit 0893b19, default config, then
 * updated twice, each time for a single reviewed change:
 *   1. the insertion marker's colorName moved from the hardcoded "ColorBlue" to
 *      "ColorBLUFOR", the player side's actual marker colour;
 *   2. the leader init fields were dropped and the Cycle-closed patrol rings collapsed
 *      into one FHQ-tasked MOVE waypoint per group, which also moved the item counts
 *      and nextID. The diff was confirmed to contain nothing else.
 */
const GOLDEN_STRIPPED = "44b7238639cfe058ed02aa7e6ce31afdcd7b0a5e0c6c5076e425787daf14a502";

group("golden regression (default config)", () => {
  const sqm = G.buildSQM(G.rollPlan(DEFAULT_CFG), DEFAULT_CFG);
  eq(sha(stripDerived(sqm)), GOLDEN_STRIPPED,
    "default output unchanged outside the derived addon blocks");
  checkStructure(sqm, "default");
});

group("determinism", () => {
  const a = G.buildSQM(G.rollPlan(DEFAULT_CFG), DEFAULT_CFG);
  const b = G.buildSQM(G.rollPlan(DEFAULT_CFG), DEFAULT_CFG);
  eq(sha(a), sha(b), "same seed produces byte-identical output");
});

group("every faction x op x strength emits a valid mission", () => {
  const factions = Object.keys(G.FACTIONS);
  const ops = Object.keys(G.OPS);
  let n = 0;
  for (const factionKey of factions) {
    for (const opKey of ops) {
      for (let strength = 0; strength < G.STRENGTH.length; strength++) {
        const cfg = { ...DEFAULT_CFG, factionKey, opKey, strength, seed: 1000 + n };
        let sqm;
        try {
          sqm = G.buildSQM(G.rollPlan(cfg), cfg);
        } catch (err) {
          ok(false, `${factionKey}/${opKey}/${strength}: threw ${err.message}`);
          continue;
        }
        ok(sqm.length > 0, `${factionKey}/${opKey}/${strength}: non-empty`);
        // Structural checks are expensive; sample rather than run all several hundred.
        if (n % 17 === 0) checkStructure(sqm, `${factionKey}/${opKey}/${strength}`);
        n++;
      }
    }
  }
  console.log(`  ${n} combinations across ${factions.length} factions, ${ops.length} ops`);
});

group("rosters resolve every role an op template asks for", () => {
  const needed = new Set();
  for (const op of Object.values(G.OPS)) {
    for (const g of op.groups) for (const r of g.roles) needed.add(r);
  }
  for (const [key, fac] of Object.entries(G.FACTIONS)) {
    for (const role of needed) {
      const cls = fac.roster[role] || fac.roster.rifle;
      ok(typeof cls === "string" && cls.length > 0,
        `${key}: role "${role}" resolves to a classname`);
    }
    ok(typeof fac.roster.rifle === "string" && fac.roster.rifle.length > 0,
      `${key}: has a rifle fallback (the :511 seam depends on it)`);
  }
});

group("camo variants never mix uniforms", () => {
  const needed = new Set(["rifle"]);
  for (const op of Object.values(G.OPS)) for (const g of op.groups) for (const r of g.roles) needed.add(r);
  for (const r of G.REINF_ROLES) needed.add(r);
  for (const s of G.PLAYER_SLOTS) needed.add(s.role);

  const withVariants = Object.entries(G.FACTIONS).filter(([, f]) => f.variants);
  ok(withVariants.length >= 10, `at least 10 factions offer a camo choice (got ${withVariants.length})`);

  let n = 0;
  for (const [key, fac] of withVariants) {
    ok(fac.variants.length >= 2, `${key}: a camo choice has at least two variants`);
    eq(JSON.stringify(fac.roster), JSON.stringify(fac.variants[0].roster),
      `${key}: the default roster is the first variant's`);

    const ids = new Set(fac.variants.map((v) => v.id));
    eq(ids.size, fac.variants.length, `${key}: variant ids are unique`);

    /* A classname belongs to exactly one uniform; one appearing in two variants means a
     * camo token was missed and the split is not a real split. */
    const owner = new Map();
    for (const v of fac.variants) {
      for (const cls of new Set(Object.values(v.roster))) {
        ok(!owner.has(cls), `${key}: ${cls} is in both ${owner.get(cls)} and ${v.label}`);
        owner.set(cls, v.label);
        ok(Array.isArray(fac.addonsOf[cls]), `${key}/${v.id}: addons known for ${cls}`);
      }
      for (const role of needed) {
        const cls = v.roster[role] || v.roster.rifle;
        ok(typeof cls === "string" && cls.length > 0, `${key}/${v.id}: role "${role}" resolves`);
      }
    }

    /* Field each variant on both sides; every emitted unit must come from that variant. */
    for (const v of fac.variants) {
      const cfg = { ...DEFAULT_CFG, factionKey: key, camo: v.id, playerFactionKey: key,
        playerCamo: v.id, squad: 16, reinforce: true, reinfGroups: 2, reinfDelay: 60,
        reinfDist: 800, opKey: "patrol_base", strength: 3, seed: 7000 + n++ };
      const plan = G.rollPlan(cfg);
      eq(plan.fac.camo && plan.fac.camo.id, v.id, `${key}/${v.id}: plan fields the chosen variant`);
      const sqm = G.buildSQM(plan, cfg);
      const mine = new Set(Object.values(v.roster));
      const stray = [...new Set([...sqm.matchAll(/type="([A-Za-z0-9_]+)"/g)].map((m) => m[1]))]
        .filter((c) => owner.has(c) && !mine.has(c));
      eq(stray.length, 0, `${key}/${v.id}: no unit from another camo${stray.length ? ` — ${stray[0]}` : ""}`);
      eq(plan.unresolvedAddons.length, 0, `${key}/${v.id}: every emitted classname resolved its addons`);
      if (n % 5 === 0) checkStructure(sqm, `${key}/${v.id}`);
    }
  }

  /* "Auto" follows the map. Russian Army (Modern) is the reported case. */
  const rus = G.FACTIONS["EAST|CUP_O_RUS_M"];
  ok(rus && rus.variants, "Russian Army (Modern) offers a camo choice");
  if (rus && rus.variants) {
    const at = (world) => G.pickVariant(rus, "auto", world);
    eq(at("Chernarus_Winter").climate, "winter", "auto picks winter camo on Chernarus (Winter)");
    eq(at("Takistan").climate, "arid", "auto picks desert camo on Takistan");
    eq(at("Chernarus_Summer").climate, "woodland", "auto picks woodland camo on Chernarus (Summer)");
    eq(at("Altis").id, rus.variants[0].id, "auto falls back to the default on a Mediterranean map");
    eq(at(undefined).id, rus.variants[0].id, "auto with no world falls back to the default");
    eq(G.pickVariant(rus, "vkpo_winter", "Takistan").id, "vkpo_winter", "an explicit pick beats the map");
    eq(G.pickVariant(rus, "no_such_camo", "Takistan").climate, "arid", "an unknown pick behaves as auto");

    for (const v of rus.variants) {
      const suffix = "_" + v.label.replace(/ /g, "_");
      const off = Object.values(v.roster).filter((c) => !c.endsWith(suffix));
      eq(off.length, 0, `Russian Army (Modern) ${v.label}: every unit ends in ${suffix}${off.length ? ` — ${off[0]}` : ""}`);
    }
  }

  /* The default uniform must suit anywhere: never snow, urban grey or jungle when the
   * faction has anything else. */
  for (const [key, fac] of withVariants) {
    const special = (z) => ["winter", "urban", "tropical"].includes(z);
    ok(!special(fac.variants[0].climate) || fac.variants.every((v) => special(v.climate)),
      `${key}: default camo ${fac.variants[0].label} is not a snow/urban/jungle pattern`);
  }

  ok(G.pickVariant(G.FACTIONS["EAST|OPF_F"], "auto", "Takistan") === null,
    "a single-uniform faction has no variant to pick");
  console.log(`  ${withVariants.length} factions, ${n} variants fielded`);
});

group("addons[] covers every unit classname emitted", () => {
  /* Markers, triggers, Zeus and spectator logics are emitted by the generator itself,
   * not drawn from a faction roster, so their requirements are the hardcoded vanilla
   * entries rather than anything in the dumps. Only unit classnames are checked here. */
  const rosterClasses = new Set();
  for (const fac of Object.values(G.FACTIONS)) {
    for (const c of Object.values(fac.roster)) rosterClasses.add(c);
    for (const c of fac.slots || []) rosterClasses.add(c);
  }

  const combos = [
    ["EAST|OPF_F", "WEST|BLU_F"],
    ["EAST|O_PAVN", "WEST|B_MACV"],
    ["WEST|CUP_B_USMC", "EAST|CUP_O_RU"],
    ["EAST|gm_fc_gc", "WEST|gm_fc_ge"],
    ["WEST|SPE_WEHRMACHT", "GUER|SPE_US_ARMY"],
  ];

  for (const [factionKey, playerFactionKey] of combos) {
    if (!G.FACTIONS[factionKey] || !G.FACTIONS[playerFactionKey]) continue;
    for (const opKey of Object.keys(G.OPS)) {
      const cfg = { ...DEFAULT_CFG, factionKey, playerFactionKey, opKey, squad: 16 };
      const plan = G.rollPlan(cfg);
      const sqm = G.buildSQM(plan, cfg);

      const declared = new Set(
        [...sqm.matchAll(/^\t"([A-Za-z0-9_]+)",?$/gm)].map((m) => m[1]));
      const emitted = [...new Set(
        [...sqm.matchAll(/type="([A-Za-z0-9_]+)"/g)].map((m) => m[1]))]
        .filter((c) => rosterClasses.has(c));

      ok(emitted.length > 0, `${factionKey}/${opKey}: emits unit classnames`);

      const required = new Set(G.addonsFor(
        [G.FACTIONS[playerFactionKey], G.FACTIONS[factionKey]], emitted));
      for (const a of required) {
        ok(declared.has(a), `${factionKey}/${playerFactionKey}/${opKey}: addons[] declares ${a}`);
      }
      for (const a of declared) {
        ok(!/^(ace_|cba_|zen_)/i.test(a),
          `${factionKey}/${playerFactionKey}/${opKey}: addons[] must not require compat addon ${a}`);
      }
      eq(plan.unresolvedAddons.length, 0,
        `${factionKey}/${playerFactionKey}/${opKey}: every emitted classname resolved its addons`);

      /* Metadata that references an addon the mission does not declare is worse than
       * no metadata: Eden shows a dependency the file cannot justify. The one legitimate
       * mismatch is Eden's own parent naming — A3_Data_F_Curator_Virtual is declared in
       * addons[] but its metadata parent is A3_Data_F_Curator — so a metadata entry that
       * prefixes a declared addon counts as justified. */
      for (const m of [...sqm.matchAll(/className="([^"]+)"/g)].map((x) => x[1])) {
        ok([...declared].some((d) => d === m || d.startsWith(m + "_")),
          `${factionKey}/${playerFactionKey}/${opKey}: AddonsMetaData ${m} is justified by addons[]`);
      }
    }
  }
});

group("worlds", () => {
  ok(G.WORLD_DATA.length > 0, "at least one world shipped");

  for (const w of G.WORLD_DATA) {
    ok(w.s > 0, `${w.w}: has a positive map size`);
    ok(w.l.length > 0, `${w.w}: has at least one anchor`);
    ok(["woodland", "winter", "arid", "tropical", "mediterranean"].includes(w.z),
      `${w.w}: has a known climate (got ${w.z})`);

    /* A location outside the map size lands off-canvas with no error, so this is the
     * assertion that catches a world whose reported mapSize under-reads its own data. */
    for (const [name, type, x, y] of w.l) {
      ok(x >= 0 && x <= w.s && y >= 0 && y <= w.s,
        `${w.w}: anchor "${name}" at ${x},${y} is inside ${w.s}`);
      ok(typeof name === "string" && name.trim().length > 0,
        `${w.w}: every anchor has a name`);
      ok("Ccvha".includes(type), `${w.w}: anchor "${name}" has a known type code`);
    }

    ok(G.anchorsFor(w, "settle").length > 0, `${w.w}: has a usable settlement anchor set`);
    /* anchorsFor must never hand back an empty picker, whatever the kind. */
    for (const kind of Object.keys(G.ANCHOR_KIND)) {
      ok(G.anchorsFor(w, kind).length > 0, `${w.w}: anchorsFor("${kind}") is non-empty`);
    }

    for (const a of G.anchorsFor(w, "all")) {
      eq(G.gridRef(a.x, a.y).length, 6, `${w.w}: gridRef("${a.n}") is 6 figures`);
    }
  }
});

group("gridRef", () => {
  for (const [x, y] of [[0, 0], [3458.95, 12966.4], [30719, 30719], [999, 999]]) {
    eq(G.gridRef(x, y).length, 6, `gridRef(${x},${y}) is 6 figures`);
  }
});

group("reinforcements", () => {
  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const cases = [
    { factionKey: "EAST|OPF_F",  side: "EAST", reinfGroups: 1, reinfDelay: 0 },
    { factionKey: "EAST|OPF_F",  side: "EAST", reinfGroups: 2, reinfDelay: 120 },
    { factionKey: "GUER|IND_F",  side: "GUER", reinfGroups: 3, reinfDelay: 300, strength: 3 },
    { factionKey: "WEST|BLU_F",  side: "WEST", reinfGroups: 4, reinfDelay: 1800, strength: 0,
      playerFactionKey: "EAST|OPF_F" },
    { factionKey: "EAST|O_PAVN", side: "EAST", reinfGroups: 4, reinfDelay: 90, opKey: "patrol_base" },
  ];

  for (const { side, ...c } of cases) {
    if (!G.FACTIONS[c.factionKey]) { ok(false, `missing faction ${c.factionKey}`); continue; }
    const off = { ...DEFAULT_CFG, ...c, reinforce: false };
    const on  = { ...off, reinforce: true, reinfDist: 800 };
    const label = `reinforce ${c.factionKey} x${c.reinfGroups}`;
    const plan = G.rollPlan(on);
    const sqm = G.buildSQM(plan, on);
    const sqmOff = G.buildSQM(G.rollPlan(off), off);
    const count = (re) => (sqm.match(re) || []).length;

    checkStructure(sqm, label);
    ok(findLayer(sqm, / - Reinforcements$/) !== null, `${label}: emits a Reinforcements layer`);
    ok(findLayer(sqmOff, / - Reinforcements$/) === null, `${label}: off emits no Reinforcements layer`);

    eq(count(/condition="\[FHQ_playableUnits, thisList\] call FHQ_fnc_detectedBy";/g), 1,
      `${label}: one detection trigger`);
    eq(count(new RegExp(`activationBy="${side}";`, "g")), 1, `${label}: detection activates by ${side}`);
    eq(count(/onActivation="detected = true; publicVariable ""detected"";";/g), 1,
      `${label}: detection raises detected`);
    eq(count(/condition="detected";/g), 1, `${label}: one delay trigger`);
    eq(count(/onActivation="detected_go = true; publicVariable ""detected_go"";";/g), 1,
      `${label}: delay trigger raises detected_go`);
    const d = c.reinfDelay;
    eq(count(new RegExp(`timeout\\[\\]=\\{${d},${d},${d}\\};`, "g")), 1,
      `${label}: delay trigger waits ${d} s`);

    eq(plan.reinf.groups.length, c.reinfGroups, `${label}: plan holds ${c.reinfGroups} groups`);
    eq(count(/expCond="detected_go";/g), c.reinfGroups, `${label}: one held waypoint per group`);
    eq(count(/type="SeekAndDestroy";/g), c.reinfGroups, `${label}: one seek-and-destroy per group`);
    eq(count(/type="Cycle";/g), c.reinfGroups, `${label}: one cycle per group`);
    eq(count(/behaviour="SAFE";/g), c.reinfGroups, `${label}: groups start SAFE`);

    /* Rolled after the garrison off the same RNG, so ticking the box must not move a
     * single garrison unit. */
    const gRe = new RegExp(`^${escapeRe(plan.fac.tag)} - ${escapeRe(plan.op.label)}$`);
    const gOn = layerText(sqm, gRe), gOff = layerText(sqmOff, gRe);
    ok(gOn !== null && gOn === gOff, `${label}: garrison layer identical with reinforcements on`);

    const declared = new Set([...sqm.matchAll(/^\t"([A-Za-z0-9_]+)",?$/gm)].map((m) => m[1]));
    const classes = [...new Set(plan.reinf.groups.flatMap((g) => g.units.map((u) => u.cls)))];
    for (const a of G.addonsFor([plan.pfac, plan.fac], classes)) {
      ok(declared.has(a), `${label}: addons[] declares ${a}`);
    }
  }
});

/* ---- report ---- */

console.log();
if (failures.length) {
  console.error(`FAILED — ${failures.length} of ${checks} checks:\n`);
  for (const f of failures.slice(0, 40)) console.error(`  - ${f}`);
  if (failures.length > 40) console.error(`  ... and ${failures.length - 40} more`);
  process.exit(1);
}
console.log(`OK — ${checks} checks passed.`);
