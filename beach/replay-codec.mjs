// Lossless, ROM-build-bound replay state codec. A reference is never implicit.
import { createHash } from "node:crypto";
import { deflateSync, inflateSync } from "node:zlib";
export const MAX_STATE_BYTES = 1024 * 1024;
export const hash = bytes => createHash("sha256").update(bytes).digest("hex");
function checkState(state) {
  if (!Buffer.isBuffer(state) || !state.length || state.length > MAX_STATE_BYTES) throw new Error("Invalid state length");
}
export function encodeState(state, reference) {
  checkState(state); checkState(reference);
  if (state.length !== reference.length) throw new Error("Reference length mismatch");
  const patch = Buffer.alloc(state.length * 4);
  let n = 0;
  for (let i = 0; i < state.length; i++) {
    if (state[i] === reference[i]) continue;
    patch.writeUIntLE(i, n, 3); patch[n+3] = state[i]; n += 4;
  }
  const full = deflateSync(state);
  const sparse = patch.subarray(0,n);
  const zipped = deflateSync(sparse);
  const best = zipped.length < sparse.length ? {encoding:"sparse-deflate", data:zipped} : {encoding:"sparse",data:sparse};
  const common = {version:2, stateBytes:state.length, snapshotSha256:hash(state)};
  if (best.data.length >= full.length) return {...common,encoding:"full-deflate",data:full.toString("base64")};
  return {...common,referenceSha256:hash(reference),encoding:best.encoding,data:best.data.toString("base64")};
}
export function decodeState(encoded, reference) {
  if (encoded?.version !== 2 || !Number.isSafeInteger(encoded.stateBytes) || encoded.stateBytes < 1 || encoded.stateBytes > MAX_STATE_BYTES || typeof encoded.data !== "string" || encoded.data.length > MAX_STATE_BYTES * 6) throw new Error("Invalid encoded state");
  const data = Buffer.from(encoded.data,"base64");
  if (data.toString("base64") !== encoded.data) throw new Error("Invalid base64");
  let state;
  if (encoded.encoding === "full-deflate") {
    state = inflateSync(data,{maxOutputLength:encoded.stateBytes});
  } else {
    checkState(reference);
    if (reference.length !== encoded.stateBytes || hash(reference) !== encoded.referenceSha256) throw new Error("Reference hash mismatch");
    if (!["sparse","sparse-deflate"].includes(encoded.encoding)) throw new Error("Unsupported state encoding");
    const patch = encoded.encoding === "sparse" ? data : inflateSync(data,{maxOutputLength:encoded.stateBytes*4});
    if (patch.length % 4 || patch.length > encoded.stateBytes*4) throw new Error("Invalid patch length");
    state = Buffer.from(reference);
    let previous = -1;
    for(let i=0;i<patch.length;i+=4) {
      const offset=patch.readUIntLE(i,3);
      if(offset<=previous || offset>=state.length) throw new Error("Invalid patch offset");
      state[offset]=patch[i+3]; previous=offset;
    }
  }
  if(state.length!==encoded.stateBytes || hash(state)!==encoded.snapshotSha256) throw new Error("Reconstructed state hash mismatch");
  return state;
}
