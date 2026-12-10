// Server-only checkpoint adapter using a scoped RPC token and a publishable API key.
// Never embed BEACH_CHECKPOINT_TOKEN in browser code or in a public source file.
import { createRpcGuard } from "./rpc-guard.mjs";
import { createDurableBudget } from "./durable-budget.mjs";
import { prepareCommit, loadReference, expandEvidence } from "./persistence-v2.mjs";
let reference, evidenceRuns = new Set();
const guard = createRpcGuard();
const budget = createDurableBudget({lease: bytes => rpc("beach_budget_lease",{p_bytes:bytes})});
const base = process.env.BEACH_SUPABASE_URL;
const publishableKey = process.env.BEACH_SUPABASE_PUBLISHABLE_KEY;
const token = process.env.BEACH_CHECKPOINT_TOKEN;
const configured = [base, publishableKey, token].filter(Boolean).length;
if (configured !== 0 && configured !== 3) {
  throw new Error("Configure all of BEACH_SUPABASE_URL, BEACH_SUPABASE_PUBLISHABLE_KEY, and BEACH_CHECKPOINT_TOKEN, or none.");
}
const root = base ? new URL("/rest/v1/rpc/", base) : null;
if (root && (root.protocol !== "https:" || root.username || root.password)) {
  throw new Error("BEACH_SUPABASE_URL must be HTTPS without credentials.");
}
function validRecord(record, romId) {
  if (!record || record.version !== 1 || record.rom_id !== romId ||
      !record.training || !Number.isSafeInteger(record.training.total) ||
      !Number.isSafeInteger(record.training.generation) ||
      !Array.isArray(record.training.champion) ||
      !Array.isArray(record.training.candidates)) {
    throw new Error("Remote checkpoint is corrupted or belongs to a different trainer ROM.");
  }
  return record.training;
}
const transferTotals = new Map();
let lastTransferReport = Date.now();
function trackTransfer(name, sent, received) {
  const row=transferTotals.get(name)||{calls:0,sent:0,received:0};
  row.calls++;row.sent+=sent;row.received+=received;
  transferTotals.set(name,row);
  if(Date.now()-lastTransferReport>=3600000) {
    console.log("Remote RPC hourly transfer estimates (bytes):",JSON.stringify(Object.fromEntries(transferTotals)));
    transferTotals.clear();lastTransferReport=Date.now();
  }
}
async function rpc(name, body) {
  const payload=JSON.stringify({ p_token: token, ...body });
  const sent=Buffer.byteLength(payload);
  guard.reserve(name,sent);
  if(name!=="beach_budget_lease")await budget.reserve(sent);
  let response, result;
  try {
    response = await fetch(new URL(name, root), {
      method:"POST", headers:{apikey:publishableKey,"Content-Type":"application/json",Accept:"application/json"},
      body:payload,signal:AbortSignal.timeout(12000),
    });
    result=await response.text();
    trackTransfer(name,sent,Buffer.byteLength(result));
    if(!response.ok)throw new Error("Remote checkpoint "+name+" failed (HTTP "+response.status+")");
    const value=JSON.parse(result);
    guard.success(name);
    return value;
  } catch(error) {
    if(result===undefined)trackTransfer(name,sent,0);
    guard.failure(name,response?.status);
    throw error;
  }
}
export function remoteConfigured() { return Boolean(root); }
export async function restoreRemote(romId) {
  if (!root) return null;
  const record = await rpc("beach_load", {});
  if(record==null)throw Error("Recovery branch requires an existing remote checkpoint");
  const training=validRecord(record,romId);
  if(!Array.isArray(record.evidence_runs)||!record.reference)throw Error("Persistence v2 migration or reference missing; refusing to train");
  reference=loadReference(record.reference);
  evidenceRuns=new Set(record.evidence_runs);
  const best=expandEvidence(record.best_evidence,reference);
  if(best && (!training.bestReplay?.replay || best.score>=training.bestReplay.score))training.bestReplay=best;
  return training;
}
export async function saveRemote(romId, training) {
  if (!root) return;
  if(!reference)throw Error("Replay reference not initialized");
  const commit=prepareCommit(training,reference,evidenceRuns);
  const result=await rpc("beach_save", {
    p_rom_id: romId,
    p_version: 1,
    p_total: training.total,
    p_training: commit.payload,
  });
  if(result!==true)throw Error("Database did not acknowledge commit");
  for(const id of commit.evidenceRuns)evidenceRuns.add(id);
  // Only clear acknowledged entries. Caller is paused while persistence runs.
  training.pendingGenerations.splice(0,commit.generationCount);
  if(training.pendingReplays)training.pendingReplays=[];
  return commit;
}

export async function listArchivedRuns() {
  if (!root) return [];
  const rows = await rpc("beach_archive_list", {});
  if (!Array.isArray(rows)) throw new Error("Invalid video archive index");
  return rows.filter(row =>
    Number.isSafeInteger(Number(row.id)) && Number.isFinite(row.score) &&
    Number.isFinite(row.total) && Number.isFinite(row.generation)
  );
}
export async function readArchivedVideo(id) {
  if (!root || !/^[1-9][0-9]{0,14}$/.test(String(id))) return null;
  const base64 = await rpc("beach_archive_read", { p_id: Number(id) });
  if (base64 === null) return null;
  if (typeof base64 !== "string" || base64.length > 6000000) throw new Error("Invalid video archive payload");
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length < 16 || bytes.length > 4194304 || bytes.subarray(0, 4).toString("hex") !== "1a45dfa3") {
    throw new Error("Invalid archived WebM");
  }
  return bytes;
}
export async function saveArchivedRun(romId, score, generation, total, webm) {
  if (!root) return false;
  if (!Buffer.isBuffer(webm) || webm.length > 4194304) throw new Error("Video larger than archive limit");
  return rpc("beach_archive_save", {
    p_rom_id: romId, p_score: score, p_generation: generation,
    p_total: total, p_video_base64: webm.toString("base64"),
  });
}

export async function saveGeneration(romId, entry) {
  if (!root) return false;
  await rpc("beach_generation_save", {
    p_rom_id: romId, p_generation: entry.generation,
    p_summary: entry.summary, p_runs: entry.runs,
  });
  return true;
}
export async function listGenerations(limit = 100) {
  if (!root) return [];
  const rows = await rpc("beach_generation_list", { p_limit: limit });
  if (!Array.isArray(rows)) throw new Error("Invalid generation archive list");
  return rows;
}
export async function readGeneration(generation) {
  if (!root || !Number.isSafeInteger(generation) || generation < 1) return null;
  return rpc("beach_generation_read", { p_generation: generation });
}

export async function list500Videos() {
  if (!root) return [];
  const rows = await rpc("beach_500_list", {});
  if (!Array.isArray(rows)) throw new Error("Invalid special recording list");
  return rows.filter(row => Number.isSafeInteger(Number(row.id)) &&
    Number.isSafeInteger(Number(row.total)) && Number(row.awards) > 0);
}
export async function read500Video(id) {
  if (!root || !/^[1-9][0-9]{0,14}$/.test(String(id))) return null;
  const base64 = await rpc("beach_500_read", { p_id: Number(id) });
  if (base64 == null) return null;
  if (typeof base64 !== "string" || base64.length > 6000000)
    throw new Error("Invalid special recording payload");
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length < 16 || bytes.length > 4194304 ||
      bytes.subarray(0,4).toString("hex") !== "1a45dfa3")
    throw new Error("Invalid special WebM recording");
  return bytes;
}
export async function save500Video(romId, round, meta, video, fullRun) {
  if (!root) return false;
  if (!Buffer.isBuffer(video) || video.length > 4194304)
    throw new Error("Milestone recording exceeds 4 MiB limit");
  return rpc("beach_500_save", {
    p_rom_id: romId, p_total: meta.total, p_generation: meta.generation,
    p_score: round.score, p_finished: round.finished,
    p_awards: meta.specialCount, p_full_run: fullRun,
    p_video_base64: video.toString("base64"),
  });
}

export async function listExtendedVideos() {
  if (!root) return [];
  const rows=await rpc("beach_extended_list",{});
  if (!Array.isArray(rows)) throw new Error("Invalid extended-record index");
  return rows.filter(row=>Number.isSafeInteger(Number(row.id)) &&
    Number.isSafeInteger(Number(row.total)) && Number.isSafeInteger(row.extendedScore));
}
export async function readExtendedVideo(id) {
  if (!root || !/^[1-9][0-9]{0,14}$/.test(String(id))) return null;
  const base64=await rpc("beach_extended_read",{p_id:Number(id)});
  if(base64==null) return null;
  if(typeof base64!=="string" || base64.length>6000000)
    throw new Error("Invalid extended-record payload");
  const bytes=Buffer.from(base64,"base64");
  if(bytes.length<16 || bytes.length>4194304 ||
    bytes.subarray(0,4).toString("hex")!=="1a45dfa3")
    throw new Error("Invalid extended-record WebM");
  return bytes;
}
export async function saveExtendedVideo(romId,round,meta,webm) {
  if (!root) return false;
  if(!Buffer.isBuffer(webm) || webm.length>4194304)
    throw new Error("Extended video exceeds 4 MiB");
  if(!round.finished || !Number.isSafeInteger(round.extendedScore) ||
      round.extendedValid===false) return false;
  return rpc("beach_extended_save",{
    p_rom_id:romId,p_total:meta.total,p_generation:meta.generation,
    p_game_score:round.score,p_extended_score:round.extendedScore,
    p_first_maxout:!!meta.firstMaxout,p_video_base64:webm.toString("base64"),
  });
}
