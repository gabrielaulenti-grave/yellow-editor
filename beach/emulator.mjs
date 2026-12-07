import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { once } from "node:events";

export const memoryFields = {
  routine: ["wSurfingMinigameRoutineNumber", 1],
  state: ["wSurfingMinigamePikachuState", 1],
  hp: ["wSurfingMinigamePikachuHP", 2],
  radness: ["wSurfingMinigameRadnessScore", 2],
  trickMeter: ["wSurfingMinigameRadnessMeter", 1],
  trickFlags: ["wSurfingMinigameTrickFlags", 1],
  landingQuality: ["wBeachTrainerLastLandingQuality", 1],
  score: ["wSurfingMinigameTotalScore", 2],
  speed: ["wSurfingMinigamePikachuSpeed", 2],
  distance: ["wSurfingMinigameDistance", 3],
  x: ["wAnimatedObject0XCoord", 1],
  y: ["wAnimatedObject0YCoord", 1],
  yOffset: ["wAnimatedObject0YOffset", 1],
  yFraction: ["wAnimatedObject0FieldC", 1],
  leftFlipProgress: ["wAnimatedObject0FieldD", 1],
  rightFlipProgress: ["wAnimatedObject0FieldE", 1],
  angle: ["wAnimatedObject0FramesetID", 1],
  descending: ["wSurfingMinigameJumpDescending", 1],
  jumpMagnitude: ["wSurfingMinigameJumpArcMagnitude", 1],
  jumpFraction: ["wSurfingMinigameJumpArcFraction", 1],
  groundHeight: ["wSurfingMinigamePikachuObjectHeight", 1],
  surfaceTile: ["wSurfingMinigameBGMapReadBuffer", 1],
  scroll: ["hSCX", 1],
  water: ["wSurfingMinigameWaveHeight", 20],
  terrainTiles: ["__lookahead__", 12],
};
export const frameLength = 160 * 144 * 4;
export const actionNames = ["Release", "Left", "Right"];

export async function openBeach(executable, romPath, symPath) {
  const [rom, source] = await Promise.all([readFile(romPath), readFile(symPath, "utf8")]);
  const symbols = new Map([...source.matchAll(/^([\da-f]+):([\da-f]{4})\s+(\S+)/gim)]
    .map(([, bank, address, label]) => [label, { bank: parseInt(bank, 16), address: parseInt(address, 16) }]));
  const signature = symbols.get("BeachTrainerSignature");
  if (signature?.bank !== 0 || rom.toString("ascii", signature.address, signature.address + 7) !== "PBEACH1") {
    throw new Error("Use the patched Pikachu’s Beach ROM and its matching .sym export.");
  }
  const addresses = [];
  for (const [label, width] of Object.values(memoryFields)) {
    if (label === "__lookahead__") continue;
    const address = symbols.get(label)?.address;
    if (!(address >= 0xc000 && address + width <= 0xffff)) throw new Error(`Missing or invalid symbol ${label}.`);
    for (let i = 0; i < width; i++) addresses.push((address + i).toString(16));
  }
  const scrollAddress = symbols.get("hSCX")?.address;
  const heightsAddress = symbols.get("wSurfingMinigameWaveHeight")?.address;
  if (!(scrollAddress >= 0xc000 && heightsAddress >= 0xc000)) throw new Error("Missing lookahead symbols");
  const terrainArgument = `T${scrollAddress.toString(16)},${heightsAddress.toString(16)}`;
  const sampleBytes = memoryFields.terrainTiles[1];
  const child = spawn(executable, [romPath, ...addresses, terrainArgument], { stdio: ["pipe", "pipe", "inherit"] });
  let request;
  let failure;
  function fail(error) {
    failure ??= error;
    if (request) {
      clearTimeout(request.timer);
      request.reject(failure);
      request = undefined;
    }
    child.kill();
  }
  child.once("error", fail);
  child.once("exit", (code, signal) => fail(new Error(`Emulator exited (${code ?? signal}).`)));
  child.stdin.on("error", fail);
  child.stdout.on("data", (bytes) => {
    let offset=0;
    while(offset<bytes.length) {
      if(!request) { fail(new Error("Unexpected emulator response.")); return; }
      const count=Math.min(bytes.length-offset,request.buffer.length-request.offset);
      bytes.copy(request.buffer,request.offset,offset,offset+count);
      request.offset+=count;offset+=count;
      if(request.offset!==request.buffer.length) continue;
      if(request.kind==="snapshot-length") {
        const length=request.buffer.readUInt32LE(0);
        if(length<1024||length>1048576) { fail(new Error("Invalid snapshot length.")); return; }
        request.kind="snapshot";request.buffer=Buffer.alloc(length);request.offset=0;
        continue;
      }
      const {buffer,resolve,timer,kind}=request;
      request=undefined;
      clearTimeout(timer);
      if(kind==="snapshot") { resolve(Buffer.from(buffer)); continue; }
      if(kind==="restore") {
        if(buffer[0]!==0x79) { fail(new Error("Snapshot restore failed.")); return; }
        resolve();continue;
      }
      resolve({state:decode(buffer),pixels:buffer.length>addresses.length+sampleBytes?buffer.subarray(addresses.length+sampleBytes):null});
    }
  });
  await once(child, "spawn");

  return {
    // This build changes diagnostics only. Maintain the confirmed existing
    // checkpoint/archive lineage rather than treating unchanged game rules
    // as a new learner; still retain the real build hash for troubleshooting.
    id: "42062167b11f9c923d935c796a07a50932698a2c6a08a379f8e10ffffe501324",
    buildId: createHash("sha256").update(rom).update(source).digest("hex"),
    snapshot() {
      if (failure) return Promise.reject(failure);
      if (request) return Promise.reject(new Error("Emulator request already in flight."));
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => fail(new Error("Emulator snapshot timed out.")), 5000);
        request = { kind:"snapshot-length", resolve, reject, timer, buffer:Buffer.alloc(4), offset:0 };
        child.stdin.write(Buffer.from([8]));
      });
    },
    restore(snapshot) {
      if (failure) return Promise.reject(failure);
      if (request) return Promise.reject(new Error("Emulator request already in flight."));
      if (!Buffer.isBuffer(snapshot) || snapshot.length < 1024 || snapshot.length > 1048576)
        return Promise.reject(new Error("Invalid snapshot buffer."));
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => fail(new Error("Emulator restore timed out.")), 5000);
        request = { kind:"restore", resolve, reject, timer, buffer:Buffer.alloc(1), offset:0 };
        const length=Buffer.alloc(4); length.writeUInt32LE(snapshot.length);
        child.stdin.write(Buffer.concat([Buffer.from([9]),length,snapshot]));
      });
    },
    step(action, pixels = false) {
      if (failure) return Promise.reject(failure);
      if (request) return Promise.reject(new Error("Emulator step already in flight."));
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => fail(new Error("Emulator frame timed out.")), 5000);
        request = { resolve, reject, timer, buffer: Buffer.allocUnsafe(addresses.length + sampleBytes + (pixels ? frameLength : 0)), offset: 0 };
        child.stdin.write(Buffer.from([action | (pixels ? 4 : 0)]));
      });
    },
    close() { child.stdin.end(); },
  };
}

export function decode(memory) {
  let offset = 0;
  const values = {};
  for (const [key, [, width]] of Object.entries(memoryFields)) {
    values[key] = memory.subarray(offset, offset + width);
    offset += width;
  }
  const byte = (key) => values[key][0];
  const bcd = (key) => {
    const [lo, hi] = values[key];
    return (hi >> 4) * 1000 + (hi & 15) * 100 + (lo >> 4) * 10 + (lo & 15);
  };
  return {
    routine: byte("routine"), state: byte("state"), hp: bcd("hp"), radness: bcd("radness"), score: bcd("score"),
    speed: values.speed.readUInt16LE() / 256, progress: Math.min(1, values.distance.readUIntBE(0, 3) / (24 * 65536)),
    x: byte("x") - 8, y: ((byte("y") + byte("yOffset")) & 255) - 16,
    trickMeter: byte("trickMeter"), trickFlags: byte("trickFlags"),
    landingQuality: byte("landingQuality"),
    leftFlipProgress: byte("leftFlipProgress"), rightFlipProgress: byte("rightFlipProgress"),
    angle: byte("angle"),
    rawY: byte("y"), yFraction: byte("yFraction"),
    descending: byte("descending"),
    jumpMagnitude: byte("jumpMagnitude"),
    jumpFraction: byte("jumpFraction"),
    groundHeight: byte("groundHeight"),
    // Read the raw animated-object Y coordinate, not the display-only Y offset.
    // Values >=144 are wrapped coordinates when Pikachu is above the viewport.
    // This unsigned modular distance is 0 at contact; it may wrap after contact.
    landingClearance: (byte("groundHeight") - byte("y") + 256) & 255,
    surfaceTile: byte("surfaceTile"),
    scroll: byte("scroll"),
    waveHeights: [...values.water],
    terrainTiles: [...values.terrainTiles],
    // The 20-height buffer starts at tile 2 relative to the aligned viewport.
    // Sample tiles at fixed screen positions; the newest entries can be offscreen.
    water: Array.from({ length: 8 }, (_, i) => values.water[((40 + 16 * i + (byte("scroll") & 15)) >> 3) - 2]),
  };
}
