import { readFileSync, existsSync, statSync } from 'node:fs';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

const glbPath = 'public/assets/models/309001.glb';
const iconPath = 'public/assets/icons/309001.webp';
const standingPath = 'public/assets/standings/309001.webp';
for (const path of [glbPath, iconPath, standingPath]) {
  if (!existsSync(path) || statSync(path).size <= 0) throw new Error(`missing asset: ${path}`);
}
function stripTextureReferences(input) {
  const magic = input.readUInt32LE(0);
  if (magic !== 0x46546c67) throw new Error('not a glb');
  const jsonLength = input.readUInt32LE(12);
  const json = JSON.parse(input.subarray(20, 20 + jsonLength).toString('utf8'));
  for (const material of json.materials ?? []) {
    if (material.pbrMetallicRoughness) {
      delete material.pbrMetallicRoughness.baseColorTexture;
      delete material.pbrMetallicRoughness.metallicRoughnessTexture;
    }
    delete material.normalTexture;
    delete material.occlusionTexture;
    delete material.emissiveTexture;
  }
  let jsonBuffer = Buffer.from(JSON.stringify(json), 'utf8');
  const padding = (4 - (jsonBuffer.length % 4)) % 4;
  if (padding) jsonBuffer = Buffer.concat([jsonBuffer, Buffer.alloc(padding, 0x20)]);
  const rest = input.subarray(20 + jsonLength);
  const header = Buffer.alloc(20);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(20 + jsonBuffer.length + rest.length, 8);
  header.writeUInt32LE(jsonBuffer.length, 12);
  header.writeUInt32LE(0x4e4f534a, 16);
  return Buffer.concat([header, jsonBuffer, rest]);
}

const buffer = stripTextureReferences(readFileSync(glbPath));
const arrayBuffer = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
const gltf = await new Promise((resolve, reject) => new GLTFLoader().parse(arrayBuffer, '', resolve, reject));
const names = gltf.animations.map((clip) => clip.name);
const required = ['wait', 'run', 'attack', 'skill', 'damage', 'down', 'win'];
const missing = required.filter((key) => !names.some((name) => name.toLowerCase().includes(`@${key}`)));
if (missing.length) throw new Error(`missing clips: ${missing.join(',')}`);
let skinnedMeshes = 0;
gltf.scene.traverse((node) => { if (node.isSkinnedMesh) skinnedMeshes += 1; });
if (!skinnedMeshes) throw new Error('no skinned meshes');
console.log(JSON.stringify({ ok: true, bytes: statSync(glbPath).size, clips: names.length, skinnedMeshes, sampleClips: names.slice(0, 8) }));
