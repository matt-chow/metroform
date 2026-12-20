import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { MAP_SIZE, Z } from '../sim/types';
import { BUILDING_COLORS } from './palette';

export const FLOOR_H = 0.085;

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
transformed.x = sgn.x * (aBox.x * 0.5 - rr) + normal.x * rr;
transformed.z = sgn.z * (aBox.z * 0.5 - rr) + normal.z * rr;
transformed.y = (sgn.y > 0.0 ? max(aBox.y - rr, rr) : rr) + normal.y * rr;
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
uniform float uLit[7];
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
  float wide = type == 2 || type == 6 ? 0.08 : 0.24;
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

interface Box { x: number; y: number; z: number; w: number; h: number; d: number; floors: number; type: number }

/** Architectural massing for one lot. Deterministic from variant. */
export function massing(x: number, y: number, type: number, floors: number, v: number, out: Box[]) {
  const cx = x + 0.5, cz = y + 0.5;
  const H = floors * FLOOR_H + 0.04;
  const jx = ((v & 7) / 7 - 0.5) * 0.08, jz = (((v >> 3) & 7) / 7 - 0.5) * 0.08;
  const swap = (v >> 6) & 1;
  const add = (ox: number, oz: number, w: number, d: number, y0: number, h: number, f: number, t = type) =>
    out.push({ x: cx + ox, y: y0, z: cz + oz, w: swap ? d : w, h, d: swap ? w : d, floors: Math.max(1, f), type: t });
  switch (type) {
    case Z.RES:
      if (floors <= 2) {
        if (v & 1) { add(-0.2, -0.12 + jz, 0.36, 0.42, 0, H, floors); add(0.2, 0.14 + jz, 0.34, 0.38, 0, H * 0.9, floors); }
        else add(jx, jz, 0.56, 0.5, 0, H, floors);
      } else if (floors <= 9) {
        if ((v >> 2) & 1) { add(jx, -0.2, 0.82, 0.32, 0, H, floors); add(jx, 0.22, 0.82, 0.3, 0, H * 0.8, Math.round(floors * 0.8)); }
        else add(jx, jz, 0.8, 0.6, 0, H, floors);
      } else {
        const pod = 2 * FLOOR_H + 0.04;
        add(0, 0, 0.86, 0.86, 0, pod, 2, Z.COM);
        add(jx, jz, 0.52, 0.52, pod, H - pod, floors - 2);
      }
      break;
    case Z.OFF:
      if (floors < 6) add(jx, jz, 0.8, 0.72, 0, H, floors);
      else {
        const pod = 2 * FLOOR_H + 0.04;
        add(0, 0, 0.88, 0.88, 0, pod, 2, Z.COM);
        if (floors >= 14) {
          const lower = (H - pod) * 0.72;
          add(jx, jz, 0.6, 0.6, pod, lower, Math.round((floors - 2) * 0.72));
          add(jx, jz, 0.42, 0.42, pod + lower, H - pod - lower, Math.round((floors - 2) * 0.28));
        } else add(jx, jz, 0.62, 0.62, pod, H - pod, floors - 2);
      }
      break;
    case Z.COM:
      add(jx * 0.5, jz * 0.5, 0.86, 0.72, 0, H, floors);
      break;
    case Z.IND:
      add(jx * 0.5, 0, 0.9, 0.74, 0, H, floors);
      if ((v & 3) === 0) add(0.32, 0.26, 0.11, 0.11, 0, H + 0.45, 1);
      break;
    case Z.UNI:
      add(0, -0.24, 0.84, 0.34, 0, H, floors);
      add(-0.24, 0.16, 0.34, 0.5, 0, H * 0.85, Math.max(1, floors - 1));
      break;
    case Z.ENT:
      add(0, 0, 0.88, 0.8, 0, H * 0.75, Math.max(1, floors - 1));
      add(0, 0, 0.5, 0.46, H * 0.75, H * 0.25 + 0.06, 1);
      break;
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
  private instCell = new Int32Array(0);
  private shown = new Uint8Array(MAP_SIZE * MAP_SIZE); // floors currently displayed per cell
  private anim = new Map<number, { t0: number; from: number }>();
  uniforms = { uLit: { value: [0, 0, 0, 0, 0, 0, 0] }, uWindow: { value: 1 } };

  constructor() {
    const base = new RoundedBoxGeometry(1, 1, 1, 2, 0.1);
    this.geo = new THREE.InstancedBufferGeometry();
    this.geo.index = base.index;
    this.geo.setAttribute('position', base.getAttribute('position'));
    this.geo.setAttribute('normal', base.getAttribute('normal'));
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

  private ensure(n: number) {
    if (n <= this.cap) return;
    this.cap = Math.ceil(n * 1.3);
    const mk = (k: number) => new THREE.InstancedBufferAttribute(new Float32Array(this.cap * k), k).setUsage(THREE.DynamicDrawUsage);
    this.aOffset = mk(3); this.aBox = mk(3); this.aInfo = mk(4); this.aColor = mk(3);
    this.geo.setAttribute('aOffset', this.aOffset);
    this.geo.setAttribute('aBox', this.aBox);
    this.geo.setAttribute('aInfo', this.aInfo);
    this.geo.setAttribute('aColor', this.aColor);
    this.baseH = new Float32Array(this.cap);
    this.baseY = new Float32Array(this.cap);
    this.instCell = new Int32Array(this.cap);
  }

  /** Rebuild all instances; cells listed in `changed` animate their growth. */
  build(btype: Uint8Array, floors: Uint8Array, variant: Uint8Array, changed: number[] | null, now: number) {
    if (changed) {
      for (const i of changed) {
        const was = this.shown[i];
        if (floors[i] > was || (floors[i] && btype[i] !== 0 && was === 0)) this.anim.set(i, { t0: now, from: was && floors[i] ? was / floors[i] : 0.02 });
      }
    } else this.anim.clear();
    const boxes: Box[] = [];
    const cells: number[] = [];
    const col = new THREE.Color();
    for (let i = 0; i < floors.length; i++) {
      this.shown[i] = floors[i];
      if (!floors[i] || !btype[i]) continue;
      const n0 = boxes.length;
      massing(i % MAP_SIZE, Math.floor(i / MAP_SIZE), btype[i], floors[i], variant[i], boxes);
      for (let k = n0; k < boxes.length; k++) cells.push(i);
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
      c[k * 3] = col.r; c[k * 3 + 1] = col.g; c[k * 3 + 2] = col.b;
      this.baseH[k] = bx.h; this.baseY[k] = bx.y; this.instCell[k] = cell;
    });
    this.geo.instanceCount = boxes.length;
    for (const a of [this.aOffset, this.aBox, this.aInfo, this.aColor]) a.needsUpdate = true;
    this.animate(now, true);
  }

  /** Grow newly built or densified buildings. */
  animate(now: number, force = false) {
    if (!this.anim.size && !force) return;
    const o = this.aOffset.array as Float32Array, b = this.aBox.array as Float32Array;
    const DUR = 1800;
    const done: number[] = [];
    const n = this.geo.instanceCount;
    for (let k = 0; k < n; k++) {
      const a = this.anim.get(this.instCell[k]);
      let f = 1;
      if (a) {
        const t = Math.min(1, (now - a.t0) / DUR);
        const e = 1 - Math.pow(1 - t, 3);
        f = a.from + (1 - a.from) * e;
        if (t >= 1) done.push(this.instCell[k]);
      }
      b[k * 3 + 1] = Math.max(0.02, this.baseH[k] * f);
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
    this.uniforms.uLit.value = [
      0,
      between(18, 23.5) ? 0.55 : between(6, 8.5) ? 0.32 : between(23.5, 6) ? 0.1 : 0.1,
      between(9, 21) ? 0.55 : 0.08,
      between(7, 19) ? 0.62 : between(19, 22) ? 0.28 : 0.05,
      between(6, 18) ? 0.4 : 0.08,
      between(8, 22) ? 0.45 : 0.06,
      between(17, 2) ? 0.75 : 0.15,
    ];
    this.uniforms.uWindow.value = 0.12 + 1.25 * night;
  }
}
