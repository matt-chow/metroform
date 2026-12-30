import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { BASE_ZONE, BIG, lotCorner, lotSize, MAP_SIZE, Z } from '../sim/types';
import { BUILDING_COLORS } from './palette';

export const FLOOR_H = 0.13;
const GREEN = 14; // colour slot for turf and playing fields

const HEAD = /* glsl */ `
attribute vec3 aOffset;
attribute vec3 aBox;
attribute vec4 aInfo;
attribute vec3 aColor;
varying vec3 vLocal;
varying vec3 vBox;
varying vec4 vInfo;
varying vec3 vNrm;
varying vec3 vCol;
`;

const VERTEX = /* glsl */ `
vec3 sgn = sign(position);
float rr = min(0.06, min(aBox.x, aBox.z) * 0.25);
vec3 transformed;
#ifdef LOWPOLY
// plain box, but as tall as the bevelled one: thin pitches and car parks would otherwise sit on the ground and z-fight
transformed = vec3(sgn.x * aBox.x * 0.5, sgn.y > 0.0 ? max(aBox.y, 2.0 * rr) : 0.0, sgn.z * aBox.z * 0.5);
#else
transformed.x = sgn.x * (aBox.x * 0.5 - rr) + normal.x * rr;
transformed.z = sgn.z * (aBox.z * 0.5 - rr) + normal.z * rr;
transformed.y = (sgn.y > 0.0 ? max(aBox.y - rr, rr) : rr) + normal.y * rr;
#endif
vLocal = transformed;
vBox = aBox;
vInfo = aInfo;
vNrm = normal;
vCol = aColor;
transformed += aOffset;
`;

const FRAG_HEAD = /* glsl */ `
varying vec3 vLocal;
varying vec3 vBox;
varying vec4 vInfo;
varying vec3 vNrm;
varying vec3 vCol;
uniform float uLit[15];
uniform float uWindow;
float hash13(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.zyx + 31.32);
  return fract((p.x + p.y) * p.z);
}
`;

const FRAG = /* glsl */ `
#include <emissivemap_fragment>
{
  diffuseColor.rgb *= vCol;
  float side = 1.0 - step(0.5, abs(vNrm.y));
  float floors = max(vInfo.x, 1.0);
  float fh = vBox.y / floors;
  float fy = vLocal.y / fh;
  bool xFace = abs(vNrm.x) > abs(vNrm.z);
  float along = xFace ? vLocal.z : vLocal.x;
  float faceW = xFace ? vBox.z : vBox.x;
  float cols = max(1.0, floor(faceW / 0.1));
  float cu = (along / faceW + 0.5) * cols;
  vec2 cell = vec2(floor(cu), floor(fy));
  vec2 f = vec2(fract(cu), fract(fy));
  int type = int(vInfo.z + 0.5);
  float wide = type == 2 || type == 6 || type == 10 || type == 12 ? 0.08 : 0.24;
  float win = step(wide, f.x) * step(f.x, 1.0 - wide) * step(0.3, f.y) * step(f.y, 0.8);
  win *= side * step(0.5, fy) * step(fy, floors - 0.1);
  if (type == 4) win *= step(0.5, fract(cell.x * 0.5));
  float faceId = xFace ? sign(vNrm.x) * 3.0 : sign(vNrm.z) * 5.0;
  float h = hash13(vec3(cell, vInfo.y * 13.0 + faceId));
  float lit = step(h, uLit[type]);
  float warm = step(0.82, hash13(vec3(cell.yx, vInfo.y + 3.0)));
  diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * 0.42 + vec3(0.03, 0.045, 0.07), win * 0.85);
  // soft ground occlusion and lighter roofs
  diffuseColor.rgb *= 0.7 + 0.3 * smoothstep(0.0, 0.5, vLocal.y);
  diffuseColor.rgb *= 1.0 + 0.08 * step(0.5, vNrm.y);
  totalEmissiveRadiance += win * lit * uWindow * mix(vec3(1.0, 0.76, 0.46), vec3(0.78, 0.88, 1.0), warm);
}
`;

function patch(mat: THREE.Material, withFrag: boolean, uniforms?: Record<string, THREE.IUniform>) {
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader = HEAD + shader.vertexShader.replace('#include <begin_vertex>', VERTEX);
    if (withFrag && uniforms) {
      Object.assign(shader.uniforms, uniforms);
      shader.fragmentShader = FRAG_HEAD + shader.fragmentShader.replace('#include <emissivemap_fragment>', FRAG);
    }
  };
}

const ROLE_NORMAL = 0, ROLE_OLD = 1, ROLE_REBUILD = 2;
const BUILD_DUR = 3200, REBUILD_DUR = 6500; // ms
const DEMOLISH = 0.32, RISE = 0.42; // rebuild timeline: old one gone by DEMOLISH, new one starts at RISE

interface Box { x: number; y: number; z: number; w: number; h: number; d: number; floors: number; type: number }

/** Architectural massing for one lot. Deterministic from variant. */
export function massing(x: number, y: number, type: number, floors: number, v: number, out: Box[]) {
  const big = BIG.has(type);
  if (big && lotCorner(type, v)) return; // multi-lot buildings are drawn once, from their anchor corner
  const cx = x + lotSize(type) / 2, cz = y + lotSize(type) / 2;
  const H = floors * FLOOR_H + 0.04;
  const jx = ((v & 7) / 7 - 0.5) * 0.08, jz = (((v >> 3) & 7) / 7 - 0.5) * 0.08;
  const swap = big ? 0 : (v >> 6) & 1;
  const style = (n: number) => ((v * 73 + 19) % 251) % n; // architectural style, decorrelated from the jitter bits
  const add = (ox: number, oz: number, w: number, d: number, y0: number, h: number, f: number, t = type) =>
    out.push({ x: cx + ox, y: y0, z: cz + oz, w: swap ? d : w, h, d: swap ? w : d, floors: Math.max(1, f), type: t });
  const pod = 2 * FLOOR_H + 0.04;
  /** Tower rising from y0 in tiers that narrow by `shrink`, sharing floors by `split`. */
  const tiers = (ox: number, oz: number, w: number, d: number, y0: number, f: number, split: number[], shrink: number) => {
    const total = f * FLOOR_H + 0.04;
    let yy = y0, ww = w, dd = d;
    split.forEach((share, k) => {
      const h = k === split.length - 1 ? y0 + total - yy : total * share;
      add(ox, oz, ww, dd, yy, h, Math.round(f * share));
      yy += h; ww *= shrink; dd *= shrink;
    });
    return yy;
  };
  const spire = (ox: number, oz: number, top: number, len: number) => add(ox, oz, 0.05, 0.05, top, len, 1, Z.NONE);
  switch (type) {
    case Z.RES:
      if (floors <= 2) {
        switch (style(3)) {
          case 0: add(-0.2, -0.12 + jz, 0.36, 0.42, 0, H, floors); add(0.2, 0.14 + jz, 0.34, 0.38, 0, H * 0.9, floors); break;
          case 1: for (let k = -1; k <= 1; k++) add(k * 0.27, jz, 0.24, 0.5, 0, H * (1 - 0.08 * Math.abs(k)), floors); break; // terrace row
          default: add(jx, jz, 0.56, 0.5, 0, H, floors);
        }
      } else if (floors <= 9) {
        switch (style(4)) {
          case 0: add(jx, -0.2, 0.82, 0.32, 0, H, floors); add(jx, 0.22, 0.82, 0.3, 0, H * 0.8, Math.round(floors * 0.8)); break;
          case 1: // U-shaped courtyard block
            add(0, -0.28, 0.86, 0.26, 0, H, floors);
            add(-0.3, 0.12, 0.26, 0.54, 0, H * 0.85, Math.round(floors * 0.85));
            add(0.3, 0.12, 0.26, 0.54, 0, H * 0.85, Math.round(floors * 0.85));
            break;
          case 2: // stepped mid-rise
            add(jx, -0.14, 0.82, 0.5, 0, H, floors);
            add(jx, 0.27, 0.82, 0.3, 0, H * 0.55, Math.round(floors * 0.55));
            break;
          default: add(jx, jz, 0.8, 0.6, 0, H, floors);
        }
      } else {
        switch (style(5)) {
          case 0: add(0, 0, 0.86, 0.86, 0, pod, 2, Z.COM); add(jx, jz, 0.52, 0.52, pod, H - pod, floors - 2); break;
          case 1: add(0, 0, 0.9, 0.9, 0, pod, 2, Z.COM); add(jx, 0, 0.74, 0.36, pod, H - pod, floors - 2); break; // slab tower
          case 2: // twin towers on a shared podium
            add(0, 0, 0.9, 0.9, 0, pod, 2, Z.COM);
            add(-0.21, -0.2, 0.36, 0.36, pod, H - pod, floors - 2);
            add(0.21, 0.2, 0.36, 0.36, pod, (H - pod) * 0.78, Math.round((floors - 2) * 0.78));
            break;
          case 3: // cross-plan point block
            add(jx, jz, 0.7, 0.3, 0, H, floors);
            add(jx, jz, 0.3, 0.7, 0, H * 0.94, Math.round(floors * 0.94));
            break;
          default: add(0, 0, 0.86, 0.86, 0, pod, 2, Z.COM); tiers(jx, jz, 0.62, 0.62, pod, floors - 2, [0.6, 0.25, 0.15], 0.82);
        }
      }
      break;
    case Z.OFF:
      if (floors < 6) {
        if (style(2)) { add(0, -0.18, 0.86, 0.46, 0, H, floors); add(-0.24, 0.24, 0.38, 0.38, 0, H * 0.7, Math.round(floors * 0.7)); }
        else add(jx, jz, 0.8, 0.72, 0, H, floors);
        break;
      }
      add(0, 0, 0.9, 0.9, 0, pod, 2, Z.COM);
      if (floors < 14) { add(jx, jz, 0.62, 0.62, pod, H - pod, floors - 2); break; }
      switch (style(6)) {
        case 0: tiers(jx, jz, 0.6, 0.6, pod, floors - 2, [0.72, 0.28], 0.7); break; // setback
        case 1: spire(jx, jz, tiers(jx, jz, 0.5, 0.5, pod, floors - 2, [0.8, 0.2], 0.72), 0.9); break; // slim tower with spire
        case 2: // twin towers
          add(-0.2, 0, 0.34, 0.5, pod, H - pod, floors - 2);
          add(0.22, 0, 0.32, 0.46, pod, (H - pod) * 0.85, Math.round((floors - 2) * 0.85));
          break;
        case 3: add(jx, 0, 0.78, 0.42, pod, H - pod, floors - 2); break; // wide slab
        case 4: spire(jx, jz, tiers(jx, jz, 0.68, 0.68, pod, floors - 2, [0.4, 0.3, 0.2, 0.1], 0.82), 0.5); break; // tapered supertall
        default: // offset-core tower with a lower wing
          add(-0.12, -0.12, 0.56, 0.56, pod, H - pod, floors - 2);
          add(0.22, 0.22, 0.4, 0.4, pod, (H - pod) * 0.45, Math.round((floors - 2) * 0.45));
      }
      break;
    case Z.COM:
      switch (style(4)) {
        case 0: add(jx * 0.5, jz * 0.5, 0.86, 0.72, 0, H, floors); break;
        case 1: add(0, 0, 0.94, 0.9, 0, H * 0.7, Math.max(1, floors - 1)); add(jx, jz, 0.5, 0.46, H * 0.7, H * 0.3 + 0.04, 1); break; // mall
        case 2: add(0, -0.2, 0.86, 0.42, 0, H, floors); add(-0.22, 0.22, 0.42, 0.4, 0, H * 0.8, Math.round(floors * 0.8)); break;
        default: for (let k = -1; k <= 1; k++) add(k * 0.28, jz, 0.26, 0.72, 0, H * (0.85 + 0.15 * ((v >> (k + 2)) & 1)), floors); // shopfronts
      }
      break;
    case Z.IND:
      switch (style(3)) {
        case 0: add(jx * 0.5, 0, 0.9, 0.74, 0, H, floors); if ((v & 3) === 0) add(0.32, 0.26, 0.11, 0.11, 0, H + 0.45, 1); break;
        case 1: for (let k = -1; k <= 1; k++) add(k * 0.29, 0, 0.27, 0.8, 0, H * (1 - 0.12 * (k + 1)), floors); break; // sawtooth sheds
        default: // shed with silos
          add(-0.16, 0, 0.56, 0.8, 0, H, floors);
          add(0.3, -0.18, 0.24, 0.24, 0, H + 0.3, 1);
          add(0.3, 0.18, 0.24, 0.24, 0, H + 0.2, 1);
      }
      break;
    case Z.UNI:
      switch ((v >> 1) & 3) {
        case 0: // L-shaped wing
          add(0, -0.24, 0.84, 0.34, 0, H, floors);
          add(-0.24, 0.16, 0.34, 0.5, 0, H * 0.85, Math.max(1, floors - 1));
          break;
        case 1: // single lecture hall
          add(jx, jz, 0.78, 0.6, 0, H, floors);
          break;
        case 2: // two parallel bars around a lawn
          add(0, -0.25, 0.82, 0.28, 0, H, floors);
          add(0, 0.25, 0.82, 0.28, 0, H * 0.8, Math.max(1, floors - 1));
          break;
        default: // hall with a bell tower
          add(0, 0.08, 0.82, 0.54, 0, H * 0.8, Math.max(1, floors - 1));
          add(0.27, -0.3, 0.16, 0.16, 0, H + 0.3, floors + 2);
      }
      break;
    case Z.ENT:
      if (floors >= 10 && style(2)) { add(0, 0, 0.9, 0.9, 0, pod * 1.5, 3, Z.ENT); add(jx, jz, 0.5, 0.5, pod * 1.5, H - pod * 1.5, floors - 3, Z.RES); break; } // hotel tower
      if (style(2)) { add(0, 0, 0.94, 0.94, 0, H * 0.5, Math.max(1, floors - 1)); add(0, 0, 0.7, 0.7, H * 0.5, H * 0.2, 1); break; } // arena
      add(0, 0, 0.88, 0.8, 0, H * 0.75, Math.max(1, floors - 1));
      add(0, 0, 0.5, 0.46, H * 0.75, H * 0.25 + 0.06, 1);
      break;
    case Z.SCHOOL:
      if (style(2)) { add(0, -0.24, 0.84, 0.3, 0, H, floors); add(-0.27, 0.14, 0.28, 0.5, 0, H, floors); add(0.27, 0.14, 0.28, 0.5, 0, H * 0.8, floors - 1); } // courtyard school
      else { add(-0.14, 0, 0.56, 0.8, 0, H, floors); add(0.3, -0.18, 0.3, 0.4, 0, H * 0.65, 1); } // block with a sports hall
      add(0.28, 0.28, 0.32, 0.32, 0, 0.02, 1, GREEN); // playing field
      break;
    case Z.CIVIC:
      if (style(2)) { add(0, 0.1, 0.86, 0.62, 0, H, floors); add(0.3, -0.32, 0.16, 0.16, 0, H + 0.32, floors + 2); } // fire station with drill tower
      else { add(jx, -0.08, 0.72, 0.56, 0, H, floors); add(jx, 0.3, 0.5, 0.2, 0, H * 0.5, 1); spire(jx + 0.2, -0.2, H, 0.35); } // police station with mast
      break;
    case Z.HOSPITAL:
      add(0, 0, 1.76, 1.6, 0, pod, 2); // outpatient podium
      add(-0.32, 0, 0.66, 1.36, pod, H - pod, floors - 2); // ward block
      add(0.48, -0.32, 0.62, 0.56, pod, (H - pod) * 0.6, Math.round((floors - 2) * 0.6));
      add(-0.32, 0, 0.36, 0.36, H, 0.03, 1, Z.NONE); // helipad
      break;
    case Z.MALL:
      add(0, 0.1, 1.8, 1.4, 0, H, floors);
      add(-0.55, 0.1, 0.6, 0.6, H, 0.2, 1); // atrium skylight
      add(0.55, 0.3, 0.56, 0.7, 0, H + 0.18, floors + 1); // anchor store
      add(0, -0.82, 1.8, 0.3, 0, 0.02, 1, Z.NONE); // car park
      break;
    case Z.STADIUM:
      add(0, 0, 1.9, 1.4, 0, 0.03, 1, GREEN); // pitch
      add(0, -1.08, 2.7, 0.56, 0, H, floors); add(0, 1.08, 2.7, 0.56, 0, H, floors);
      add(-1.24, 0, 0.42, 1.6, 0, H * 0.8, floors - 1); add(1.24, 0, 0.42, 1.6, 0, H * 0.8, floors - 1);
      for (const [sx, sz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) spire(sx * 1.3, sz * 1.18, H, 0.75); // floodlights
      break;
    case Z.TOWER:
      add(0, 0, 1.8, 1.8, 0, pod * 2, 4, Z.COM);
      if (style(2)) spire(0, 0, tiers(0, 0, 1.2, 1.2, pod * 2, floors - 4, [0.42, 0.28, 0.18, 0.12], 0.8), 2.4); // tapered supertall
      else { // twin towers with a skybridge
        tiers(-0.42, 0, 0.7, 0.8, pod * 2, floors - 4, [0.8, 0.2], 0.75);
        tiers(0.42, 0, 0.7, 0.8, pod * 2, floors - 4, [0.8, 0.2], 0.75);
        add(0, 0, 0.3, 0.3, H * 0.55, FLOOR_H * 2, 2);
      }
      break;
    case Z.MIX: { // shops at street level, homes above
      const g = FLOOR_H + 0.04;
      add(0, 0, 0.9, 0.82, 0, g, 1, Z.COM);
      if (floors > 1) {
        if (style(2)) add(jx, jz, 0.82, 0.7, g, H - g, floors - 1, Z.RES);
        else { add(jx, -0.14, 0.82, 0.46, g, H - g, floors - 1, Z.RES); add(jx, 0.26, 0.82, 0.3, g, (H - g) * 0.6, Math.round((floors - 1) * 0.6), Z.RES); }
      }
      break;
    }
    default:
      add(0, 0, 0.6, 0.6, 0, H, floors);
  }
}

/** Instanced, procedurally massed buildings with a lit-window shader. */
export class Buildings {
  mesh: THREE.Mesh;
  private geo: THREE.InstancedBufferGeometry;
  private cap = 0;
  private aOffset!: THREE.InstancedBufferAttribute;
  private aBox!: THREE.InstancedBufferAttribute;
  private aInfo!: THREE.InstancedBufferAttribute;
  private aColor!: THREE.InstancedBufferAttribute;
  private baseH = new Float32Array(0);
  private baseY = new Float32Array(0);
  private baseW = new Float32Array(0);
  private baseD = new Float32Array(0);
  private instCell = new Int32Array(0);
  private instRole = new Uint8Array(0);
  private shown = new Uint8Array(MAP_SIZE * MAP_SIZE); // floors currently displayed per cell
  private shownType = new Uint8Array(MAP_SIZE * MAP_SIZE);
  private anim = new Map<number, { t0: number; oldType: number; oldFloors: number }>();
  uniforms = { uLit: { value: new Array<number>(15).fill(0) }, uWindow: { value: 1 } };

  constructor() {
    this.geo = new THREE.InstancedBufferGeometry();
    this.useBase(this.rounded);
    this.ensure(4096);
    const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.82, metalness: 0.0, emissive: 0x000000 });
    patch(mat, true, this.uniforms);
    const depth = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
    patch(depth, false);
    this.mesh = new THREE.Mesh(this.geo, mat);
    this.mesh.customDepthMaterial = depth;
    this.mesh.castShadow = true;
    this.mesh.receiveShadow = true;
    this.mesh.frustumCulled = false;
  }

  private rounded = new RoundedBoxGeometry(1, 1, 1, 2, 0.1);
  private box = new THREE.BoxGeometry(1, 1, 1);
  private useBase(base: THREE.BufferGeometry) {
    this.geo.index = base.index;
    this.geo.setAttribute('position', base.getAttribute('position'));
    this.geo.setAttribute('normal', base.getAttribute('normal'));
  }

  /** Plain 12-triangle boxes instead of bevelled ones. */
  setLowPoly(on: boolean) {
    this.useBase(on ? this.box : this.rounded);
    for (const m of [this.mesh.material as THREE.Material, this.mesh.customDepthMaterial!]) {
      if (on) m.defines = { ...m.defines, LOWPOLY: '' }; else delete m.defines?.LOWPOLY;
      m.needsUpdate = true;
    }
  }

  private ensure(n: number) {
    if (n <= this.cap) return;
    this.cap = Math.ceil(n * 1.3);
    const mk = (k: number) => new THREE.InstancedBufferAttribute(new Float32Array(this.cap * k), k).setUsage(THREE.DynamicDrawUsage);
    this.aOffset = mk(3); this.aBox = mk(3); this.aInfo = mk(4); this.aColor = mk(3);
    this.geo.setAttribute('aOffset', this.aOffset);
    this.geo.setAttribute('aBox', this.aBox);
    this.geo.setAttribute('aInfo', this.aInfo);
    this.geo.setAttribute('aColor', this.aColor);
    // three.js caches the instance limit from the first upload; drop it so the bigger buffers draw in full
    delete (this.geo as { _maxInstanceCount?: number })._maxInstanceCount;
    this.baseH = new Float32Array(this.cap);
    this.baseY = new Float32Array(this.cap);
    this.baseW = new Float32Array(this.cap);
    this.baseD = new Float32Array(this.cap);
    this.instCell = new Int32Array(this.cap);
    this.instRole = new Uint8Array(this.cap);
  }

  /** Rebuild all instances; cells listed in `changed` animate their growth. */
  build(btype: Uint8Array, floors: Uint8Array, variant: Uint8Array, changed: number[] | null, now: number) {
    if (changed) {
      for (const i of changed) {
        const was = this.shown[i], wasType = this.shownType[i];
        if (!floors[i] || !btype[i]) continue;
        if (!was && lotCorner(btype[i], variant[i])) continue; // no instances here to finish an animation
        const prev = this.anim.get(i);
        if (!was || !wasType || (prev && !prev.oldFloors)) this.anim.set(i, { t0: prev?.t0 ?? now, oldType: 0, oldFloors: 0 }); // still rising: keep rising
        // taller or different building: the old structure comes down first (keep the original if already mid-demolition)
        else if (floors[i] > was || btype[i] !== wasType) this.anim.set(i, prev?.oldFloors ? { ...prev, t0: Math.max(prev.t0, now - DEMOLISH * REBUILD_DUR) } : { t0: now, oldType: wasType, oldFloors: was });
      }
    } else this.anim.clear();
    const boxes: Box[] = [];
    const cells: number[] = [];
    const roles: number[] = [];
    const col = new THREE.Color();
    const push = (i: number, type: number, f: number, role: number) => {
      const n0 = boxes.length;
      massing(i % MAP_SIZE, Math.floor(i / MAP_SIZE), type, f, variant[i], boxes);
      for (let k = n0; k < boxes.length; k++) { cells.push(i); roles.push(role); }
    };
    for (let i = 0; i < floors.length; i++) {
      this.shown[i] = floors[i];
      this.shownType[i] = btype[i];
      const a = this.anim.get(i);
      if (a?.oldFloors) push(i, a.oldType, a.oldFloors, ROLE_OLD);
      if (!floors[i] || !btype[i]) continue;
      push(i, btype[i], floors[i], a?.oldFloors ? ROLE_REBUILD : ROLE_NORMAL);
    }
    this.ensure(boxes.length);
    const o = this.aOffset.array as Float32Array, b = this.aBox.array as Float32Array, inf = this.aInfo.array as Float32Array, c = this.aColor.array as Float32Array;
    boxes.forEach((bx, k) => {
      const cell = cells[k];
      o[k * 3] = bx.x; o[k * 3 + 1] = bx.y; o[k * 3 + 2] = bx.z;
      b[k * 3] = bx.w; b[k * 3 + 1] = bx.h; b[k * 3 + 2] = bx.d;
      inf[k * 4] = bx.floors; inf[k * 4 + 1] = variant[cell] + k * 0.37; inf[k * 4 + 2] = bx.type; inf[k * 4 + 3] = 0;
      col.set(BUILDING_COLORS[bx.type] ?? BUILDING_COLORS[0]);
      const j = ((variant[cell] * 37) % 17) / 17 - 0.5;
      col.offsetHSL(j * 0.03, j * 0.05, j * 0.07);
      if (roles[k] === ROLE_OLD) col.multiplyScalar(0.8); // weathered, about to come down
      c[k * 3] = col.r; c[k * 3 + 1] = col.g; c[k * 3 + 2] = col.b;
      this.baseH[k] = bx.h; this.baseY[k] = bx.y; this.baseW[k] = bx.w; this.baseD[k] = bx.d;
      this.instCell[k] = cell; this.instRole[k] = roles[k];
    });
    this.geo.instanceCount = boxes.length;
    for (const a of [this.aOffset, this.aBox, this.aInfo, this.aColor]) a.needsUpdate = true;
    this.animate(now, true);
  }

  /**
   * New lots rise from the ground. Upgrades and redevelopment play in two acts:
   * the old structure sinks away, a foundation slab sits briefly, then the new building rises.
   */
  animate(now: number, force = false) {
    if (!this.anim.size && !force) return;
    const o = this.aOffset.array as Float32Array, b = this.aBox.array as Float32Array;
    const done = new Set<number>();
    const n = this.geo.instanceCount;
    const easeOut = (t: number) => 1 - Math.pow(1 - t, 3);
    for (let k = 0; k < n; k++) {
      const cell = this.instCell[k], role = this.instRole[k];
      const a = this.anim.get(cell);
      let f = 1, gone = false;
      if (a) {
        const rebuild = a.oldFloors > 0;
        const t = Math.min(1, (now - a.t0) / (rebuild ? REBUILD_DUR : BUILD_DUR));
        if (t >= 1) done.add(cell);
        if (!rebuild) f = 0.02 + 0.98 * easeOut(t);
        else if (role === ROLE_OLD) { const d = Math.min(1, t / DEMOLISH); f = 1 - d * d * d; gone = d >= 1; }
        else f = t < RISE ? 0 : 0.02 + 0.98 * easeOut((t - RISE) / (1 - RISE));
      } else if (role === ROLE_OLD) gone = true; // finished demolition left in the buffer until the next rebuild
      b[k * 3] = gone ? 0 : this.baseW[k];
      b[k * 3 + 2] = gone ? 0 : this.baseD[k];
      b[k * 3 + 1] = gone ? 0 : Math.max(0.02, this.baseH[k] * f);
      o[k * 3 + 1] = this.baseY[k] * f;
    }
    for (const c of done) this.anim.delete(c);
    this.aOffset.needsUpdate = true;
    this.aBox.needsUpdate = true;
  }

  /** Window lighting from time of day (hours). */
  setTime(hour: number, night: number) {
    const h = hour;
    const between = (a: number, b: number) => (a <= b ? h >= a && h < b : h >= a || h < b);
    const lit = [
      0,
      between(18, 23.5) ? 0.55 : between(6, 8.5) ? 0.32 : between(23.5, 6) ? 0.1 : 0.1,
      between(9, 21) ? 0.55 : 0.08,
      between(7, 19) ? 0.62 : between(19, 22) ? 0.28 : 0.05,
      between(6, 18) ? 0.4 : 0.08,
      between(8, 22) ? 0.45 : 0.06,
      between(17, 2) ? 0.75 : 0.15,
    ];
    // newer types follow their demand category; hospitals and emergency services never close
    this.uniforms.uLit.value = [...BASE_ZONE.map((z, t) => (t === Z.HOSPITAL || t === Z.CIVIC ? 0.6 : lit[z])), 0];
    this.uniforms.uWindow.value = 0.12 + 1.25 * night;
  }
}
