import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { sampleAt } from '../sim/geometry';
import type { NetCache } from '../sim/net';
import { TRAIN_STRIDE } from '../sim/sim';
import type { StockId } from '../sim/types';
import type { NetView } from '../game/protocol';
import { LEVEL_Y } from './network';

const CAR = 0.22;
const DIMS: Record<StockId, [number, number]> = { light: [0.15, 0.11], heavy: [0.2, 0.13], express: [0.17, 0.1] };

/** Instanced carriages placed along the track from the worker's train buffer. */
export class TrainLayer {
  mesh: THREE.InstancedMesh;
  private cap = 4096;
  private m = new THREE.Matrix4();
  private q = new THREE.Quaternion();
  private c = new THREE.Color();
  private white = new THREE.Color('#ffffff');
  private up = new THREE.Vector3(0, 1, 0);
  /** Latest screen-space positions for picking: id -> world xz. */
  positions = new Map<number, { x: number; y: number }>();

  constructor() {
    const g = new RoundedBoxGeometry(1, 1, 1, 2, 0.22);
    const mat = new THREE.MeshLambertMaterial({ color: 0xffffff, depthTest: false, transparent: true });
    this.mesh = new THREE.InstancedMesh(g, mat, this.cap);
    this.mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(this.cap * 3), 3);
    this.mesh.renderOrder = 30;
    this.mesh.frustumCulled = false;
    this.mesh.count = 0;
  }

  update(cur: Float32Array, prev: Float32Array, alpha: number, net: NetView, cache: NetCache, lineOffset: (seg: number, line: number) => number, time: number, highlightLine: number | null) {
    const prevById = new Map<number, number>();
    for (let i = 0; i + TRAIN_STRIDE <= prev.length; i += TRAIN_STRIDE) prevById.set(prev[i + 8], i);
    const lineById = cache.lineById;
    const trainById = new Map(net.trains.map((t) => [t.id, t]));
    let n = 0;
    this.positions.clear();
    for (let i = 0; i + TRAIN_STRIDE <= cur.length; i += TRAIN_STRIDE) {
      const lineId = cur[i + 3], cars = cur[i + 4], state = cur[i + 6], seg = cur[i + 7], id = cur[i + 8], dir = cur[i + 9];
      let pos = cur[i + 10];
      const pi = prevById.get(id);
      if (pi !== undefined && prev[pi + 7] === seg && prev[pi + 9] === dir) pos = prev[pi + 10] + (pos - prev[pi + 10]) * alpha;
      const pl = cache.geom.get(seg);
      const line = lineById.get(lineId);
      if (!pl || !line) continue;
      const level = cache.segById.get(seg)?.kind ?? 'surface';
      const off = lineOffset(seg, lineId) + (dir > 0 ? 0.075 : -0.075);
      const [w, h] = DIMS[line.stock];
      const t = trainById.get(id);
      const gen = t ? Object.values(t.up).reduce((a, b) => a + b, 0) : 0;
      this.c.set(line.color).lerp(this.white, Math.min(0.45, 0.1 + gen * 0.025));
      if (state === 3 && Math.floor(time / 2) % 2 === 0) this.c.set('#ff6b5b');
      const dim = highlightLine != null && highlightLine !== lineId;
      if (dim) this.c.multiplyScalar(0.35);
      for (let k = 0; k < cars && n < this.cap; k++) {
        const s = pos - k * CAR - CAR / 2;
        const d = dir > 0 ? s : pl.length - s;
        const p = sampleAt(pl, Math.max(0, Math.min(pl.length, d)));
        const ox = Math.sin(p.angle) * off, oz = -Math.cos(p.angle) * off;
        const x = p.x + ox, z = p.y + oz;
        if (k === 0) this.positions.set(id, { x, y: z });
        this.q.setFromAxisAngle(this.up, -p.angle);
        const nose = line.stock === 'express' && (k === 0 || k === cars - 1) ? 0.92 : 1;
        this.m.compose(new THREE.Vector3(x, LEVEL_Y[level] + 0.1 + h / 2, z), this.q, new THREE.Vector3(CAR * 0.9 * nose, h, w));
        this.mesh.setMatrixAt(n, this.m);
        this.mesh.setColorAt(n, this.c);
        n++;
      }
    }
    this.mesh.count = n;
    this.mesh.instanceMatrix.needsUpdate = true;
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
  }
}
