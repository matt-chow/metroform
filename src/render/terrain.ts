import * as THREE from 'three';
import { MAP_SIZE, REGION_SIZE, REGIONS_PER_SIDE, T, type City } from '../sim/types';
import { DARK, LIGHT, PAL, ZONE_TINT } from './palette';

const PX = 8; // texture pixels per cell

/** Paints the ground: land, soft-edged water and parks, street grid, locked regions. */
export class Terrain {
  canvas = document.createElement('canvas');
  texture: THREE.CanvasTexture;
  mesh: THREE.Mesh;
  private water = document.createElement('canvas');
  /** Dark-palette copy of the ground, faded in at night when the map follows the clock. */
  private nightCanvas = document.createElement('canvas');
  private nightTexture: THREE.CanvasTexture;
  private uNight = { value: 0 };
  /** Paint both palettes and crossfade them, instead of repainting on a theme switch. */
  blend = false;

  constructor() {
    this.canvas.width = this.canvas.height = MAP_SIZE * PX;
    this.water.width = this.water.height = MAP_SIZE * PX;
    this.nightCanvas.width = this.nightCanvas.height = MAP_SIZE * PX;
    const tex = (c: HTMLCanvasElement) => {
      const t = new THREE.CanvasTexture(c);
      t.colorSpace = THREE.SRGBColorSpace;
      t.anisotropy = 8;
      return t;
    };
    this.texture = tex(this.canvas);
    this.nightTexture = tex(this.nightCanvas);
    // emissiveMap lets the ground keep its own colours at night (see setNight)
    const mat = new THREE.MeshStandardMaterial({ map: this.texture, emissiveMap: this.texture, emissive: '#ffffff', emissiveIntensity: 0, roughness: 1, metalness: 0 });
    mat.onBeforeCompile = (sh) => {
      sh.uniforms.uNight = this.uNight;
      sh.uniforms.uNightMap = { value: this.nightTexture };
      const ground = 'mix(texture2D(map, vMapUv), texture2D(uNightMap, vMapUv), uNight)';
      sh.fragmentShader = 'uniform float uNight;\nuniform sampler2D uNightMap;\n' + sh.fragmentShader
        .replace('#include <map_fragment>', `diffuseColor *= ${ground};`)
        .replace('#include <emissivemap_fragment>', `totalEmissiveRadiance *= ${ground}.rgb;`);
    };
    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(MAP_SIZE, MAP_SIZE), mat);
    this.mesh.rotation.x = -Math.PI / 2;
    this.mesh.position.set(MAP_SIZE / 2, 0, MAP_SIZE / 2);
    this.mesh.receiveShadow = true;
    this.trees.castShadow = true;
    this.trees.frustumCulled = false; // instance bounds would go stale as trees are replanted
    this.trees.count = 0;
  }

  /** Trees for parks (sparse) and forests (dense), jittered deterministically per cell. */
  trees = new THREE.InstancedMesh(new THREE.ConeGeometry(0.13, 0.36, 6).translate(0, 0.18, 0), new THREE.MeshStandardMaterial({ roughness: 1 }), MAP_SIZE * MAP_SIZE * 3);

  private plantTrees(city: City) {
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), p = new THREE.Vector3(), s = new THREE.Vector3(), col = new THREE.Color();
    (this.trees.material as THREE.MeshStandardMaterial).color.set(PAL.tree);
    let n = 0;
    for (let i = 0; i < city.terrain.length; i++) {
      const t = city.terrain[i];
      if (t !== T.PARK && t !== T.FOREST) continue;
      let h = (i * 2654435761) >>> 0;
      const rnd = () => ((h = (h * 1103515245 + 12345) >>> 0) >>> 8) / 16777216;
      const count = t === T.FOREST ? 3 : rnd() < 0.5 ? 1 : 0;
      for (let k = 0; k < count; k++) {
        const sc = 0.7 + rnd() * 0.7;
        p.set((i % MAP_SIZE) + 0.15 + rnd() * 0.7, 0, Math.floor(i / MAP_SIZE) + 0.15 + rnd() * 0.7);
        s.set(sc, sc * (0.8 + rnd() * 0.6), sc);
        this.trees.setMatrixAt(n, m.compose(p, q, s));
        this.trees.setColorAt(n++, col.setScalar(0.8 + rnd() * 0.4));
      }
    }
    this.trees.count = n;
    this.trees.instanceMatrix.needsUpdate = true;
    if (this.trees.instanceColor) this.trees.instanceColor.needsUpdate = true;
  }

  private cone = this.trees.geometry;
  private lowCone = new THREE.ConeGeometry(0.13, 0.36, 4).translate(0, 0.18, 0);
  setLowPoly(on: boolean) {
    this.trees.geometry = on ? this.lowCone : this.cone;
    this.trees.castShadow = !on;
  }

  /** 0 = day, 1 = night: dim blue moonlight would otherwise blur land and water together. */
  setNight(night: number) {
    (this.mesh.material as THREE.MeshStandardMaterial).emissiveIntensity = 0.45 * night;
    this.uNight.value = this.blend ? night : 0;
  }

  draw(city: City) {
    this.plantTrees(city);
    if (!this.blend) this.paint(city, this.canvas);
    else {
      const keep = { ...PAL };
      Object.assign(PAL, LIGHT); this.paint(city, this.canvas);
      Object.assign(PAL, DARK); this.paint(city, this.nightCanvas);
      Object.assign(PAL, keep);
      this.nightTexture.needsUpdate = true;
    }
    this.texture.needsUpdate = true;
  }

  private paint(city: City, canvas: HTMLCanvasElement) {
    const N = MAP_SIZE;
    const ctx = canvas.getContext('2d')!;
    // base land per cell, painted small then scaled up smoothly for soft district blends
    const small = document.createElement('canvas');
    small.width = small.height = N;
    const sctx = small.getContext('2d')!;
    const img = sctx.createImageData(N, N);
    for (let i = 0; i < N * N; i++) {
      const x = i % N, y = Math.floor(i / N);
      const locked = !city.regionUnlocked[Math.floor(y / REGION_SIZE) * REGIONS_PER_SIDE + Math.floor(x / REGION_SIZE)];
      const base = locked ? PAL.landLocked : PAL.land;
      const tint = ZONE_TINT[city.zone[i]] ?? ZONE_TINT[0];
      const park = city.terrain[i] === T.PARK || city.terrain[i] === T.FOREST;
      const c = city.terrain[i] === T.FOREST ? PAL.forest : park ? PAL.park : base;
      const k = locked ? 0.4 : 1;
      const grain = ((x * 73856093) ^ (y * 19349663)) & 3;
      img.data[i * 4] = c[0] + (park ? 0 : tint[0] * k) + grain;
      img.data[i * 4 + 1] = c[1] + (park ? 0 : tint[1] * k) + grain;
      img.data[i * 4 + 2] = c[2] + (park ? 0 : tint[2] * k) + grain;
      img.data[i * 4 + 3] = 255;
    }
    sctx.putImageData(img, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.filter = 'blur(3px)';
    ctx.drawImage(small, 0, 0, N * PX, N * PX);
    ctx.filter = 'none';

    // streets between built-up blocks
    ctx.strokeStyle = PAL.road;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    for (let y = 1; y < N; y++) for (let x = 1; x < N; x++) {
      const i = y * N + x;
      if (city.terrain[i] !== T.LAND) continue;
      const built = city.floors[i] > 0;
      if (x % 2 === 0 && (built || city.floors[i - 1] > 0) && city.terrain[i - 1] === T.LAND) { ctx.moveTo(x * PX, y * PX); ctx.lineTo(x * PX, (y + 1) * PX); }
      if (y % 2 === 0 && (built || city.floors[i - N] > 0) && city.terrain[i - N] === T.LAND) { ctx.moveTo(x * PX, y * PX); ctx.lineTo((x + 1) * PX, y * PX); }
    }
    ctx.stroke();

    // water with blurred organic shoreline
    const w = this.water.getContext('2d')!;
    w.clearRect(0, 0, N * PX, N * PX);
    w.fillStyle = '#fff';
    for (let i = 0; i < N * N; i++) if (city.terrain[i] === T.WATER) w.fillRect((i % N) * PX - 1, Math.floor(i / N) * PX - 1, PX + 2, PX + 2);
    const layer = (color: string, blur: number, alpha: number) => {
      const tmp = document.createElement('canvas');
      tmp.width = tmp.height = N * PX;
      const t = tmp.getContext('2d')!;
      t.filter = `blur(${blur}px)`;
      t.drawImage(this.water, 0, 0);
      t.filter = 'none';
      t.globalCompositeOperation = 'source-in';
      t.fillStyle = color;
      t.fillRect(0, 0, N * PX, N * PX);
      ctx.globalAlpha = alpha;
      ctx.drawImage(tmp, 0, 0);
      ctx.globalAlpha = 1;
    };
    layer(PAL.waterEdge, 9, 0.9);
    layer(PAL.water, 4, 1);
    layer(PAL.water, 2, 1);

    // locked regions: darken and outline
    ctx.save();
    for (let r = 0; r < REGIONS_PER_SIDE ** 2; r++) {
      if (city.regionUnlocked[r]) continue;
      const rx = (r % REGIONS_PER_SIDE) * REGION_SIZE * PX, ry = Math.floor(r / REGIONS_PER_SIDE) * REGION_SIZE * PX;
      ctx.fillStyle = PAL.lockShade;
      ctx.fillRect(rx, ry, REGION_SIZE * PX, REGION_SIZE * PX);
      ctx.strokeStyle = PAL.lockHatch;
      ctx.lineWidth = 2;
      ctx.beginPath();
      for (let k = -REGION_SIZE * PX; k < REGION_SIZE * PX; k += 22) { ctx.moveTo(rx + k, ry); ctx.lineTo(rx + k + REGION_SIZE * PX, ry + REGION_SIZE * PX); }
      ctx.save();
      ctx.beginPath();
      ctx.rect(rx, ry, REGION_SIZE * PX, REGION_SIZE * PX);
      ctx.clip();
      ctx.beginPath();
      for (let k = -REGION_SIZE * PX; k < REGION_SIZE * PX; k += 22) { ctx.moveTo(rx + k, ry); ctx.lineTo(rx + k + REGION_SIZE * PX, ry + REGION_SIZE * PX); }
      ctx.stroke();
      ctx.restore();
    }
    ctx.strokeStyle = PAL.regionEdge;
    ctx.setLineDash([10, 8]);
    ctx.lineWidth = 2;
    for (let r = 0; r < REGIONS_PER_SIDE ** 2; r++) {
      if (!city.regionUnlocked[r]) continue;
      const x0 = r % REGIONS_PER_SIDE, y0 = Math.floor(r / REGIONS_PER_SIDE);
      const edge = (dx: number, dy: number) => {
        const x = x0 + dx, y = y0 + dy;
        return x < 0 || y < 0 || x >= REGIONS_PER_SIDE || y >= REGIONS_PER_SIDE || !city.regionUnlocked[y * REGIONS_PER_SIDE + x];
      };
      const S = REGION_SIZE * PX, X = x0 * S, Y = y0 * S;
      ctx.beginPath();
      if (edge(0, -1)) { ctx.moveTo(X, Y); ctx.lineTo(X + S, Y); }
      if (edge(0, 1)) { ctx.moveTo(X, Y + S); ctx.lineTo(X + S, Y + S); }
      if (edge(-1, 0)) { ctx.moveTo(X, Y); ctx.lineTo(X, Y + S); }
      if (edge(1, 0)) { ctx.moveTo(X + S, Y); ctx.lineTo(X + S, Y + S); }
      ctx.stroke();
    }
    ctx.restore();
  }
}

/** Translucent data layer drawn just above the ground. */
export class OverlayLayer {
  canvas = document.createElement('canvas');
  texture: THREE.CanvasTexture;
  mesh: THREE.Mesh;

  constructor() {
    this.canvas.width = this.canvas.height = MAP_SIZE;
    this.texture = new THREE.CanvasTexture(this.canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.magFilter = THREE.LinearFilter;
    const mat = new THREE.MeshBasicMaterial({ map: this.texture, transparent: true, depthWrite: false, opacity: 0.85 });
    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(MAP_SIZE, MAP_SIZE), mat);
    this.mesh.rotation.x = -Math.PI / 2;
    this.mesh.position.set(MAP_SIZE / 2, 0.03, MAP_SIZE / 2);
    this.mesh.renderOrder = 2;
    this.mesh.visible = false;
  }

  paint(fn: (i: number) => [number, number, number, number] | null) {
    const ctx = this.canvas.getContext('2d')!;
    const img = ctx.createImageData(MAP_SIZE, MAP_SIZE);
    for (let i = 0; i < MAP_SIZE * MAP_SIZE; i++) {
      const c = fn(i);
      if (!c) continue;
      img.data.set([c[0], c[1], c[2], c[3]], i * 4);
    }
    ctx.putImageData(img, 0, 0);
    this.texture.needsUpdate = true;
    this.mesh.visible = true;
  }

  hide() { this.mesh.visible = false; }
}
