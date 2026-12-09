import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { loadPartThumbnailModel } from './ldrawLoaderHelper';
import { getPartDefinitionOrFallback } from './partsCatalogService';
import { getLDrawColor } from './colors';
import { PLATE_HEIGHT, STUD_SPACING } from './proceduralBricks';

const THUMBNAIL_SIZE = 128;
const MAX_CACHE_ENTRIES = 500;
const HEAVY_PART_STUD_AREA = 1024;

const CAMERA_DIRECTION = new THREE.Vector3(1, 0.82, 1.18).normalize();
const CAMERA_MARGIN = 1.08;

export const partThumbnailCache = new Map<string, string>();

interface ThumbnailJob {
  key: string;
  partId: string;
  colorCode: number;
  priority: number;
  sequence: number;
  cancelled: boolean;
  settled: boolean;
  resolve: (dataUrl: string | null) => void;
}

interface ThumbnailContext {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.OrthographicCamera;
  modelHolder: THREE.Group;
  environmentTexture: THREE.Texture | null;
  handleContextLost: (event: Event) => void;
  handleContextRestored: () => void;
}

interface ThumbnailModel {
  group: THREE.Group;
  dispose: () => void;
}

const pendingThumbnails = new Map<string, Promise<string | null>>();
const jobQueue: ThumbnailJob[] = [];

let context: ThumbnailContext | null = null;
let contextFailed = false;
let contextLost = false;
let activeJob: ThumbnailJob | null = null;
let paused = false;
let nextSequence = 0;

function normalizePartId(partId: string): string {
  return partId.trim().replace(/\.dat$/i, '').toLowerCase();
}

function thumbnailKey(partId: string, colorCode: number): string {
  return `${colorCode}:${normalizePartId(partId)}`;
}

function createThumbnailContext(): ThumbnailContext | null {
  if (context) return context;
  if (contextFailed) return null;

  try {
    const canvas = document.createElement('canvas');
    canvas.width = THUMBNAIL_SIZE;
    canvas.height = THUMBNAIL_SIZE;

    const renderer = new THREE.WebGLRenderer({
      canvas,
      alpha: true,
      antialias: false,
      preserveDrawingBuffer: true,
      powerPreference: 'low-power',
    });
    renderer.setPixelRatio(1);
    renderer.setSize(THUMBNAIL_SIZE, THUMBNAIL_SIZE, false);
    renderer.setClearColor(0x000000, 0);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;

    const scene = new THREE.Scene();

    const pmremGenerator = new THREE.PMREMGenerator(renderer);
    const environmentTexture = pmremGenerator.fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environment = environmentTexture;
    scene.environmentIntensity = 0.65;
    pmremGenerator.dispose();

    const hemisphere = new THREE.HemisphereLight(0xffffff, 0x30343a, 1.5);
    const keyLight = new THREE.DirectionalLight(0xffffff, 2.2);
    keyLight.position.set(4, 8, 6);
    const fillLight = new THREE.DirectionalLight(0xdce6ff, 1.0);
    fillLight.position.set(-6, 3, -3);
    const rimLight = new THREE.DirectionalLight(0xffffff, 0.85);
    rimLight.position.set(-2, 4, -8);
    scene.add(hemisphere, keyLight, fillLight, rimLight);

    const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.01, 100);
    camera.up.set(0, 1, 0);

    const modelHolder = new THREE.Group();
    modelHolder.name = 'ThumbnailModelHolder';
    scene.add(modelHolder);

    const handleContextLost = (event: Event) => {
      event.preventDefault();
      contextLost = true;
      console.warn(
        '[Blocchi Thumbnails] Contexto WebGL perdido. A fila de miniaturas foi pausada até a restauração.'
      );
      if (activeJob && !activeJob.cancelled) {
        activeJob.cancelled = true;
        settleJob(activeJob, null);
      }
    };

    const handleContextRestored = () => {
      contextLost = false;
      console.warn(
        '[Blocchi Thumbnails] Contexto WebGL restaurado. Recriando renderer e retomando a fila.'
      );
      disposeThumbnailContext();
      pumpQueue();
    };

    canvas.addEventListener('webglcontextlost', handleContextLost);
    canvas.addEventListener('webglcontextrestored', handleContextRestored);

    context = {
      renderer,
      scene,
      camera,
      modelHolder,
      environmentTexture,
      handleContextLost,
      handleContextRestored,
    };
    return context;
  } catch (error) {
    contextFailed = true;
    console.warn('[Blocchi Thumbnails] WebGL indisponível; ícones genéricos serão usados.', error);
    return null;
  }
}

function disposeThumbnailContext(): void {
  const ctx = context;
  if (!ctx) return;

  context = null;
  ctx.renderer.domElement.removeEventListener('webglcontextlost', ctx.handleContextLost);
  ctx.renderer.domElement.removeEventListener(
    'webglcontextrestored',
    ctx.handleContextRestored
  );
  ctx.environmentTexture?.dispose();
  ctx.renderer.dispose();
}

function frameModel(group: THREE.Group, ctx: ThumbnailContext): boolean {
  group.updateMatrixWorld(true);

  const initialBox = new THREE.Box3().setFromObject(group);
  if (initialBox.isEmpty()) return false;

  const center = initialBox.getCenter(new THREE.Vector3());
  const radius = Math.max(initialBox.getSize(new THREE.Vector3()).length() * 0.5, 0.01);

  group.position.sub(center);
  group.updateMatrixWorld(true);

  const distance = Math.max(radius * 8, 4);
  ctx.camera.position.copy(CAMERA_DIRECTION).multiplyScalar(distance);
  ctx.camera.near = Math.max(distance - radius * 3, 0.01);
  ctx.camera.far = distance + radius * 3;
  ctx.camera.lookAt(0, 0, 0);
  ctx.camera.updateProjectionMatrix();
  ctx.camera.updateMatrixWorld(true);

  const box = new THREE.Box3().setFromObject(group);
  const corner = new THREE.Vector3();
  const cameraCorner = new THREE.Vector3();
  let maxX = 0;
  let maxY = 0;

  for (let ix = 0; ix < 2; ix++) {
    for (let iy = 0; iy < 2; iy++) {
      for (let iz = 0; iz < 2; iz++) {
        corner.set(
          ix === 0 ? box.min.x : box.max.x,
          iy === 0 ? box.min.y : box.max.y,
          iz === 0 ? box.min.z : box.max.z
        );
        cameraCorner.copy(corner).applyMatrix4(ctx.camera.matrixWorldInverse);
        maxX = Math.max(maxX, Math.abs(cameraCorner.x));
        maxY = Math.max(maxY, Math.abs(cameraCorner.y));
      }
    }
  }

  const halfExtent = Math.max(maxX, maxY, 0.01) * CAMERA_MARGIN;
  ctx.camera.left = -halfExtent;
  ctx.camera.right = halfExtent;
  ctx.camera.top = halfExtent;
  ctx.camera.bottom = -halfExtent;
  ctx.camera.updateProjectionMatrix();

  return true;
}

function yieldToMainThread(): Promise<void> {
  return new Promise((resolve) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      resolve();
    };

    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(finish);
    }
    window.setTimeout(finish, 32);
  });
}

function createSimplifiedHeavyPart(partId: string, colorCode: number): ThumbnailModel | null {
  const part = getPartDefinitionOrFallback(partId);
  const studArea = part.dimensions.studsX * part.dimensions.studsZ;
  const isBaseplate = part.category === 'Plates - Baseplates';

  if (!isBaseplate && studArea < HEAVY_PART_STUD_AREA) return null;

  const width = Math.max(part.dimensions.studsX, 1) * STUD_SPACING;
  const depth = Math.max(part.dimensions.studsZ, 1) * STUD_SPACING;
  const height = Math.max(part.dimensions.heightPlates, 1) * PLATE_HEIGHT;
  const geometry = new THREE.BoxGeometry(width, height, depth);
  geometry.translate(0, height / 2, 0);

  const color = getLDrawColor(colorCode);
  const material = new THREE.MeshStandardMaterial({
    color: new THREE.Color(color.hex),
    roughness: 0.4,
    metalness: color.category === 'metallic' ? 0.6 : 0.05,
    transparent: Boolean(color.isTrans || color.category === 'transparent'),
    opacity: color.isTrans || color.category === 'transparent' ? 0.75 : 1,
    side: THREE.DoubleSide,
  });

  const mesh = new THREE.Mesh(geometry, material);
  const group = new THREE.Group();
  group.add(mesh);

  return {
    group,
    dispose: () => {
      geometry.dispose();
      material.dispose();
    },
  };
}

async function buildThumbnailModel(
  partId: string,
  colorCode: number
): Promise<ThumbnailModel> {
  const simplified = createSimplifiedHeavyPart(partId, colorCode);
  if (simplified) return simplified;

  const loaded = await loadPartThumbnailModel(partId, colorCode);
  return {
    group: loaded.group,
    dispose: loaded.dispose,
  };
}

async function renderPartThumbnail(job: ThumbnailJob): Promise<string | null> {
  if (job.cancelled) return null;

  const ctx = createThumbnailContext();
  if (!ctx) return null;

  await yieldToMainThread();
  if (job.cancelled || contextLost || context !== ctx) return null;

  let model: ThumbnailModel | null = null;
  let addedToScene = false;

  try {
    model = await buildThumbnailModel(job.partId, job.colorCode);
    if (job.cancelled || contextLost || context !== ctx) return null;

    ctx.modelHolder.add(model.group);
    addedToScene = true;

    if (!frameModel(model.group, ctx)) return null;

    ctx.renderer.render(ctx.scene, ctx.camera);
    let dataUrl = ctx.renderer.domElement.toDataURL('image/webp', 0.85);
    if (!dataUrl.startsWith('data:image/webp')) {
      dataUrl = ctx.renderer.domElement.toDataURL('image/png');
    }
    return dataUrl;
  } catch (error) {
    console.warn(
      `[Blocchi Thumbnails] Falha ao gerar a miniatura de "${job.partId}" (cor ${job.colorCode}).`,
      error
    );
    return null;
  } finally {
    if (model) {
      if (addedToScene) ctx.modelHolder.remove(model.group);
      model.dispose();
    }
  }
}

function settleJob(job: ThumbnailJob, dataUrl: string | null): void {
  if (job.settled) return;
  job.settled = true;
  job.resolve(dataUrl);
}

function cancelJob(job: ThumbnailJob): void {
  if (job.cancelled) return;
  job.cancelled = true;
  settleJob(job, null);
}

function takeNextJob(): ThumbnailJob | null {
  while (jobQueue.length > 0) {
    jobQueue.sort((a, b) => a.priority - b.priority || a.sequence - b.sequence);
    const job = jobQueue.pop();
    if (!job) return null;
    if (!job.cancelled) return job;
  }
  return null;
}

function storeCachedThumbnail(key: string, dataUrl: string): void {
  partThumbnailCache.delete(key);
  partThumbnailCache.set(key, dataUrl);

  while (partThumbnailCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = partThumbnailCache.keys().next().value;
    if (oldestKey === undefined) break;
    partThumbnailCache.delete(oldestKey);
  }
}

function pumpQueue(): void {
  if (paused || contextLost || contextFailed || activeJob) return;

  const job = takeNextJob();
  if (!job) return;

  activeJob = job;

  void (async () => {
    try {
      await yieldToMainThread();
      const dataUrl = await renderPartThumbnail(job);
      if (dataUrl && !job.cancelled) {
        storeCachedThumbnail(job.key, dataUrl);
      }
      settleJob(job, dataUrl);
    } catch (error) {
      console.warn('[Blocchi Thumbnails] Job de miniatura interrompido.', error);
      settleJob(job, null);
    } finally {
      activeJob = null;
      await yieldToMainThread();
      pumpQueue();
    }
  })();
}

export function getCachedPartThumbnail(
  partId: string,
  colorCode: number
): string | undefined {
  const key = thumbnailKey(partId, colorCode);
  const cached = partThumbnailCache.get(key);
  if (cached !== undefined) {
    partThumbnailCache.delete(key);
    partThumbnailCache.set(key, cached);
  }
  return cached;
}

export function requestPartThumbnail(
  partId: string,
  colorCode: number,
  options: { priority?: number } = {}
): Promise<string | null> {
  const key = thumbnailKey(partId, colorCode);
  if (!normalizePartId(partId)) return Promise.resolve(null);

  const cached = getCachedPartThumbnail(partId, colorCode);
  if (cached) return Promise.resolve(cached);

  const pending = pendingThumbnails.get(key);
  if (pending) return pending;

  const promise = new Promise<string | null>((resolve) => {
    jobQueue.push({
      key,
      partId,
      colorCode,
      priority: options.priority ?? 0,
      sequence: nextSequence++,
      cancelled: false,
      settled: false,
      resolve,
    });
  });

  pendingThumbnails.set(key, promise);
  void promise.then(() => {
    if (pendingThumbnails.get(key) === promise) {
      pendingThumbnails.delete(key);
    }
  });
  pumpQueue();

  return promise;
}

export function cancelPartThumbnail(partId: string, colorCode: number): void {
  const key = thumbnailKey(partId, colorCode);

  const queuedIndex = jobQueue.findIndex((job) => job.key === key);
  if (queuedIndex >= 0) {
    const [queued] = jobQueue.splice(queuedIndex, 1);
    cancelJob(queued);
  }

  if (activeJob?.key === key) {
    cancelJob(activeJob);
  }

  pendingThumbnails.delete(key);
}

export function cancelAllPendingPartThumbnails(): void {
  const queued = jobQueue.splice(0, jobQueue.length);
  for (const job of queued) cancelJob(job);
  if (activeJob) cancelJob(activeJob);
  pendingThumbnails.clear();
}

export function pauseThumbnailQueue(): void {
  paused = true;
}

export function resumeThumbnailQueue(): void {
  if (!paused) return;
  paused = false;
  pumpQueue();
}
